// SPDX-License-Identifier: Apache-2.0
// Local, non-deploying tools. Keep snapshot material and generated candidates private.
import { AssertionError, strict as assert } from 'node:assert';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { carryForward, Mode } from './plan';
import { prepare, reviewChanges } from './release';

const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const write = (path: string, obj: unknown) => writeFileSync(path, JSON.stringify(obj), { flag: 'wx', mode: 0o600 });

function main([action, ...args]: string[]) {
    if (action === 'stage' && args.length === 4) {
        const [previous, fresh, account, out] = args;
        const current = read(fresh);
        const candidate = carryForward(read(previous), current, account);
        if (current !== candidate) write(out, candidate);
        return;
    }
    if (action === 'review' && args.length === 4) {
        reviewChanges(read(args[0]), read(args[1]), read(args[2]), read(args[3]));
        console.log('Resource actions and candidate match. No change set executed.');
        return;
    }
    assert(
        action === 'prepare' && (args.length === 2 || args.length === 4),
        'Expected prepare INPUT NEW_DIRECTORY [WORKLOAD MODE] or review REVIEW TEMPLATE CHANGE_SET CURRENT_STACK'
    );
    const [input, dir, name, mode] = args;
    const candidate = prepare(read(input), args.length === 4 ? { name, mode: mode as Mode } : undefined);
    mkdirSync(dir, { mode: 0o700 });
    for (const [key, value] of Object.entries(candidate)) write(join(dir, key + '.json'), value);
    console.log('Prepared local files only:', Object.keys(candidate).join(', '));
}

try {
    main(process.argv.slice(2));
} catch (error) {
    console.error(
        'Stopped:',
        error instanceof AssertionError ? error.message : 'Check input shape, file access and output path.'
    );
    process.exitCode = 1;
}
