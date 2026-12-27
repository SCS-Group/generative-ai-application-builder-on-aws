// SPDX-License-Identifier: Apache-2.0
import { strict as assert } from 'node:assert';
import {
    dashboardKey,
    fingerprint,
    Json,
    managed,
    migration,
    Mode,
    names,
    standalone,
    Target,
    transition,
    verifyCurrent
} from './plan';
import { Bindings, combine, dashboardStack, render } from './views';

export interface Snapshot extends Bindings {
    target: Target;
    original: Json;
    originalHash: string;
    current: Json;
    live: Json | null;
}
export interface Inputs {
    account: string;
    staged: Json;
    stagedHash: string;
    combined: Json | null;
    sources: Snapshot[];
}

function match(actual: unknown, expected: unknown, message: string): void {
    assert(fingerprint(actual) === fingerprint(expected), message);
}

// One step per review. Only the single selected application gets an update candidate.
// The independent dashboard may be refreshed without changing any application.
export function prepare(input: Inputs, selection?: { name: string; mode: Mode }) {
    const { sources, account, staged } = input;
    const targets = sources.map((s) => s.target);
    assert(fingerprint(staged) === input.stagedHash, 'Staged root changed');
    const shared = standalone(staged, account);
    match(managed(shared, targets, account), staged, 'Staged exceptions do not match deployed modes');
    const boards = {} as Record<Target['name'], Json>;
    assert(new Set(sources.map((s) => s.parameters.UseCaseUUID)).size === names.length, 'Duplicate use case');
    for (const source of sources) {
        const { original, current, target } = source;
        assert(fingerprint(original) === source.originalHash, 'Original template hash mismatch');
        verifyCurrent(current, original, target, account);
        const board = render(original, source);
        match(render(shared, source), board, 'Staged charts differ from deployed charts');
        if (target.mode === 'retired') assert(source.live === null, 'Retired dashboard still present');
        else match(source.live, board, 'Live dashboard differs from reconstructed source');
        boards[target.name] = board;
    }
    const body = combine(boards);
    if (!selection) {
        if (input.combined === null) {
            assert(
                targets.every((t) => t.mode === 'standalone'),
                'Missing combined dashboard'
            );
        }
        return { dashboard: dashboardStack(body) };
    }

    const selected = sources.find((s) => s.target.name === selection.name);
    assert(selected && selected.target.mode !== selection.mode, 'Select one application and a different mode');
    transition(selected.target.mode, selection.mode);
    if (selection.mode === 'retired' || selected.target.mode === 'standalone') {
        match(input.combined, body, 'Verify combined dashboard before changing any workload');
    }
    const next = targets.map((t) => (t.name === selection.name ? { ...t, mode: selection.mode } : t));
    assert(
        !next.some((t) => t.mode === 'retired') || next.every((t) => t.mode !== 'standalone'),
        'Redirect all links before retirement. Restore all originals before reverting links'
    );
    const root = migration(selected.original, selection.mode);
    const future = managed(shared, next, account);
    const originalKey = dashboardKey(selected.original);
    const action = selection.mode === 'retired' ? 'Remove' : selected.target.mode === 'retired' ? 'Add' : 'OutputOnly';
    const review = {
        stackId: selected.target.stackId,
        logicalId: originalKey,
        action,
        currentHash: fingerprint(selected.current),
        candidateHash: fingerprint(root),
        previousStagedHash: input.stagedHash,
        candidateStagedHash: fingerprint(future)
    };
    return { root, future, review };
}

// Require the exact CloudFormation resource action, with a separate check for
// the candidate template because output-only diffs may have no resource rows.
export function reviewChanges(
    review: NonNullable<ReturnType<typeof prepare>['review']>,
    proposed: Json,
    plan: Json,
    currentStack: Json
) {
    assert(
        currentStack.StackId === review.stackId &&
            plan.StackId === review.stackId &&
            plan.Status === 'CREATE_COMPLETE' &&
            plan.ExecutionStatus === 'AVAILABLE' &&
            !plan.NextToken,
        'Incomplete or wrong change set'
    );
    assert(fingerprint(proposed) === review.candidateHash, 'Unexpected change set template');
    // UsePreviousValue can still resolve a new SSM value. Require a complete comparison.
    const previous = new Map<string, Json>(currentStack.Parameters.map((p: Json) => [p.ParameterKey, p]));
    assert(
        Array.isArray(plan.Parameters) &&
            previous.size === currentStack.Parameters.length &&
            previous.size === plan.Parameters.length,
        'Missing or duplicate stack parameters'
    );
    for (const p of plan.Parameters) {
        const prior = previous.get(p.ParameterKey);
        assert(
            prior &&
                prior.ResolvedValue === p.ResolvedValue &&
                (p.UsePreviousValue === true ||
                    (prior.ParameterValue !== '****' &&
                        typeof p.ParameterValue === 'string' &&
                        p.ParameterValue === prior.ParameterValue)),
            'Changed or unverifiable stack parameter'
        );
        previous.delete(p.ParameterKey);
    }
    assert(!previous.size, 'Omitted stack parameter');
    const sortedTags = (stack: Json) => [...(stack.Tags ?? [])].sort((a, b) => a.Key.localeCompare(b.Key));
    match(sortedTags(currentStack), sortedTags(plan), 'Stack tags changed');
    if (plan.RoleARN) assert(plan.RoleARN === currentStack.RoleARN, 'Execution role changed');
    const changes = plan.Changes;
    assert(
        Array.isArray(changes) && changes.length === (review.action === 'OutputOnly' ? 0 : 1),
        'Unexpected resource action count'
    );
    if (changes.length) {
        const change = changes[0].ResourceChange;
        assert(
            changes[0].Type === 'Resource' &&
                change.Action === review.action &&
                change.LogicalResourceId === review.logicalId &&
                change.ResourceType === 'AWS::CloudWatch::Dashboard' &&
                !change.ChangeSetId &&
                (!change.Replacement || change.Replacement === 'False'),
            'Unexpected resource change'
        );
    }
}
