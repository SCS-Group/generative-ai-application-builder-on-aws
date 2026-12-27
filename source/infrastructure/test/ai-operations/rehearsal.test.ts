// SPDX-License-Identifier: Apache-2.0
import { App } from 'aws-cdk-lib';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Template } from 'aws-cdk-lib/assertions';
import { context } from '../../cdk.json';
import { AgentBuilderStack } from '../../lib/use-case-stacks/agent-core/agent-builder-stack';
import {
    carryForward,
    dashboardKey,
    destination,
    fingerprint,
    Json,
    managed,
    migration,
    Mode,
    names,
    Target
} from '../../ai-operations/plan';
import { Inputs, prepare, reviewChanges, Snapshot } from '../../ai-operations/release';
import { render } from '../../ai-operations/views';

const account = '111122223333';
const params = [{ ParameterKey: 'Example', ParameterValue: '/fixture', ResolvedValue: 'unchanged' }];
const prefix = 'arn:aws:cloudformation:us-east-1:' + account + ':stack/';
let template: Json;
let snapshot: Inputs;
let body: Json;

function source(root: Json, index: number): Snapshot {
    const physical: Snapshot['physical'] = {};
    for (const [id, r] of Object.entries<Json>(root.Resources)) {
        if (['AWS::Cognito::UserPool', 'AWS::Cognito::UserPoolClient', 'AWS::ApiGatewayV2::Api'].includes(r.Type)) {
            physical[id] = { type: r.Type, id: 'synthetic-' + index + '-' + id };
        }
    }
    const params = {
        UseCaseUUID: 'abcdef0' + index + '-0000-4000-8000-000000000000',
        ExistingCognitoUserPoolId: index ? 'existing-pool-' + index : '',
        ExistingCognitoUserPoolClient: index ? 'existing-client-' + index : ''
    };
    const target: Target = {
        name: names[index],
        mode: 'standalone',
        stackId: prefix + 'Example' + index + '/' + params.UseCaseUUID
    };
    const original = structuredClone(root);
    // Real roots can have independent WAF, function and asset revisions.
    const waf = Object.values<Json>(original.Resources).find((r) => r.Type === 'AWS::WAFv2::WebACL')!;
    waf.Properties.Description = 'Pinned firewall ' + index;
    return {
        target,
        original,
        originalHash: fingerprint(original),
        current: structuredClone(original),
        parameters: params,
        physical,
        live: render(original, { parameters: params, physical })
    };
}

beforeAll(() => {
    const app = new App({ context });
    const stack = new AgentBuilderStack(app, 'AgentBuilderStack', {
        solutionID: context.solution_id,
        solutionVersion: context.solution_version,
        solutionName: context.solution_name,
        applicationTrademarkName: context.application_trademark_name
    });
    template = Template.fromStack(stack).toJSON();
    snapshot = {
        account,
        staged: template,
        stagedHash: fingerprint(template),
        combined: null,
        sources: names.map((_, i) => source(template, i))
    };
    const root = prepare(snapshot).dashboard!;
    const resources = Object.values<Json>(root.Resources);
    expect(resources).toHaveLength(1);
    expect(resources[0]).toMatchObject({
        Type: 'AWS::CloudWatch::Dashboard',
        Properties: { DashboardName: destination }
    });
    body = JSON.parse(resources[0].Properties.DashboardBody);
}, 60000);

function evaluate(root: Json, node: any, stackId: string): any {
    if (typeof node !== 'object') return node;
    if (node.Ref) return node.Ref === 'AWS::StackId' ? stackId : node.Ref;
    if (node['Fn::FindInMap']) {
        const [map, row, key] = node['Fn::FindInMap'];
        return root.Mappings[map][row][key];
    }
    if (node['Fn::If']) {
        const [key, a, b] = node['Fn::If'];
        return evaluate(root, evaluate(root, root.Conditions[key], stackId) ? a : b, stackId);
    }
    const key = Object.keys(node)[0];
    const results = node[key].map((n: Json) => evaluate(root, n, stackId));
    switch (key) {
        case 'Fn::Equals':
            return results[0] === results[1];
        case 'Fn::And':
            return results.every(Boolean);
        case 'Fn::Or':
            return results.some(Boolean);
        case 'Fn::Not':
            return !results[0];
        default:
            throw new Error('Unexpected condition');
    }
}

function checkMode(root: Json, id: string, mode: Mode) {
    const link = root.Outputs.CloudwatchDashboardUrl.Value['Fn::Join'][1][5];
    expect(evaluate(root, link, id)).toBe(mode === 'standalone' ? dashboardKey(template) : destination);
    expect(evaluate(root, root.Conditions.DeployCustomDashboard, id)).toBe(mode !== 'retired');
}

function step(state: Inputs, index: number, mode: Mode) {
    const item = state.sources[index];
    const { root, future, review } = prepare(state, { name: item.target.name, mode });
    expect(root!.Resources).toEqual(item.original.Resources);
    expect(future!.Resources).toEqual(template.Resources);
    const old = item.target.mode;
    expect(review!.action).toBe(mode === 'retired' ? 'Remove' : old === 'retired' ? 'Add' : 'OutputOnly');
    const plan = {
        StackId: item.target.stackId,
        Status: 'CREATE_COMPLETE',
        ExecutionStatus: 'AVAILABLE',
        Changes:
            review!.action === 'OutputOnly'
                ? []
                : [
                      {
                          Type: 'Resource',
                          ResourceChange: {
                              Action: review!.action,
                              LogicalResourceId: review!.logicalId,
                              ResourceType: 'AWS::CloudWatch::Dashboard'
                          }
                      }
                  ]
    };
    reviewChanges(review!, root!, { ...plan, Parameters: params }, { StackId: plan.StackId, Parameters: params });
    item.target.mode = mode;
    item.current = root!;
    item.live = mode === 'retired' ? null : render(item.original, item);
    state.staged = future!;
    state.stagedHash = fingerprint(future);
    checkMode(root!, item.target.stackId, mode);
    const next = carryForward(future!, template, account);
    expect(carryForward(next, template, account)).toEqual(future);
    for (const t of state.sources) checkMode(next, t.target.stackId, t.target.mode);
    checkMode(next, item.target.stackId + '-other', 'standalone');
}

test('independent view preserves every widget, region, binding, formula and dashboard default', () => {
    expect(body.widgets).toHaveLength(45);
    const rows = body.widgets.flatMap((w: Json) => w.properties.metrics);
    expect(rows).toHaveLength(198);
    expect(rows.filter((r: Json[]) => r[0]?.expression)).toHaveLength(9);
    let offset = 0;
    for (const [index, item] of snapshot.sources.entries()) {
        const { widgets, ...options } = item.live!;
        expect(body).toMatchObject(options);
        expect(body.widgets.slice(index * 15, index * 15 + 15)).toEqual(
            widgets.map((w: Json) => ({
                ...w,
                y: w.y + offset,
                properties: { ...w.properties, title: item.target.name + ' · ' + w.properties.title }
            }))
        );
        offset += Math.max(...widgets.map((w: Json) => w.y + w.height));
    }
});

test('rehearse all redirects, retirements, future managed updates, restores and link reversals', () => {
    const state = structuredClone(snapshot);
    state.combined = body;
    for (const i of [0, 1, 2]) step(state, i, 'redirect');
    for (const i of [0, 1, 2]) step(state, i, 'retired');
    expect(JSON.stringify(prepare(state).dashboard)).toContain('ai-operations');
    for (const i of [2, 1, 0]) step(state, i, 'redirect');
    for (const i of [2, 1, 0]) step(state, i, 'standalone');
    expect(state).toEqual({ ...snapshot, combined: body });
}, 60000);

test('refuses early link switches, retirement and rollback', () => {
    const state = structuredClone(snapshot);
    const name = names[0];
    expect(() => prepare(state, { name, mode: 'redirect' })).toThrow();
    state.combined = body;
    expect(() => prepare(state, { name, mode: 'retired' })).toThrow();
    step(state, 0, 'redirect');
    expect(() => prepare(state, { name, mode: 'retired' })).toThrow();
    step(state, 1, 'redirect');
    step(state, 2, 'redirect');
    step(state, 0, 'retired');
    expect(() => prepare(state, { name: names[2], mode: 'standalone' })).toThrow();
});

test('rejects stale inputs, changed WAF, output consumers, account and identity mistakes', () => {
    for (const change of [
        (s: Inputs) => {
            s.sources[0].original.Resources.newFunction = {};
        },
        (s: Inputs) => {
            s.sources[0].current.Resources.firewall = { Type: 'AWS::WAFv2::WebACL' };
        },
        (s: Inputs) => {
            s.sources[0].live!.widgets[0].properties.metrics.pop();
        },
        (s: Inputs) => {
            s.sources[0].parameters.UseCaseUUID = s.sources[1].parameters.UseCaseUUID;
        },
        (s: Inputs) => {
            s.sources[0].target.stackId = s.sources[2].target.stackId;
        },
        (s: Inputs) => {
            s.account = '999999999999';
        },
        (s: Inputs) => {
            s.stagedHash = 'changed';
        },
        (s: Inputs) => {
            s.sources[1].physical = {};
        },
        (s: Inputs) => {
            s.sources[2].target.name = names[1];
        }
    ]) {
        const input = structuredClone(snapshot);
        change(input);
        expect(() => prepare(input)).toThrow();
    }
    const root = structuredClone(template);
    root.Outputs.Duplicate = { Value: { Ref: dashboardKey(root) } };
    expect(() => migration(root, 'redirect')).toThrow();
    root.Outputs = template.Outputs;
    root.Resources[dashboardKey(root)].DeletionPolicy = 'Retain';
    expect(() => migration(root, 'retired')).toThrow();
});

test('rejects an unexpected change set even when the application template looks right', () => {
    const { review, root } = prepare({ ...snapshot, combined: body }, { name: names[0], mode: 'redirect' });
    const current = { StackId: review!.stackId, Parameters: params };
    const verified = { ...current, Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE', Changes: [] };
    reviewChanges(review!, root!, verified, current);
    for (const edit of [
        { NextToken: 'more' },
        { StackId: 'other' },
        { Status: 'FAILED' },
        { Parameters: [{ ...params[0], UsePreviousValue: true, ResolvedValue: 'changed' }] },
        { Tags: [{ Key: 'unexpected', Value: 'change' }] },
        { RoleARN: 'other' },
        { Parameters: [] },
        { Changes: [{ Type: 'Resource', ResourceChange: { Action: 'Modify' } }] }
    ]) {
        expect(() => reviewChanges(review!, root!, { ...verified, ...edit }, current)).toThrow();
    }
    expect(() => reviewChanges(review!, template, verified, current)).toThrow();
});

test('default staging is identical and changes to registered definitions stop publication', () => {
    expect(carryForward(template, template, account)).toBe(template);
    const staged = managed(
        template,
        snapshot.sources.map((s) => ({ ...s.target, mode: 'redirect' })),
        account
    );
    const fresh = structuredClone(template);
    fresh.Resources[dashboardKey(fresh)].Properties.DashboardBody = 'changed';
    expect(() => carryForward(staged, fresh, account)).toThrow();
    delete staged.Metadata.AiOperationsTargets;
    expect(() => carryForward(staged, template, account)).toThrow();
});

// Run the real asset script against a throwaway CDK assembly and an AWS CLI test double.
// This checks that failed reads stop the first upload and the normal default is byte-identical.
test('isolates staging, carries the registry and blocks publication on failed reads', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-operations-test-'));
    const key = 'AgentBuilderStack.template.json';
    const staged = managed(
        template,
        snapshot.sources.map((s) => ({ ...s.target, mode: 'retired' })),
        account
    );
    try {
        const infra = join(dir, 'infrastructure');
        const out = join(infra, 'cdk.out');
        mkdirSync(out, { recursive: true });
        for (const part of ['ai-operations', 'node_modules', 'tsconfig.json']) {
            symlinkSync(resolve(__dirname, '../..', part), join(infra, part));
        }
        writeFileSync(
            join(dir, 'aws'),
            `#!/bin/bash
set -eu
case "$1 $2" in
 "sts get-caller-identity") echo 111122223333 ;;
 "s3api list-objects-v2")
   case "$MOCK" in
     missing) echo '{}' ;;
     denied) exit 1 ;;
     *) echo '{"Contents":[{"Key":"AgentBuilderStack.template.json"}]}' ;;
   esac ;;
 "s3api get-object") cp previous.json "\${!#}" ;;
 "s3 cp") cp "$6" "$MOCK.result" ;;
 *) exit 2 ;;
esac
`,
            { mode: 0o700 }
        );
        const manifest = { files: { root: { source: { path: key, packaging: 'file' }, destinations: {} } } };
        writeFileSync(join(out, 'test.assets.json'), JSON.stringify(manifest));
        const text = JSON.stringify(template, null, 2);
        writeFileSync(join(out, key), text);
        writeFileSync(join(dir, 'previous.json'), JSON.stringify(staged));
        const run = (mode: string) =>
            spawnSync('bash', [resolve(__dirname, '../../../stage-assets.sh')], {
                cwd: dir,
                encoding: 'utf8',
                env: {
                    PATH: dir + ':' + process.env.PATH,
                    HOME: dir,
                    STAGING_AWS_REGION: 'us-east-1',
                    STAGE_ASSETS_ASSUME_YES: 'true',
                    STAGE_ASSETS_SKIP_ECR: 'true',
                    MOCK: mode
                }
            });
        expect(run('denied').status).not.toBe(0);
        expect(existsSync(join(dir, 'denied.result'))).toBe(false);
        expect(run('missing').status).toBe(0);
        expect(readFileSync(join(dir, 'missing.result'), 'utf8')).toBe(text);
        const guarded = run('guarded');
        expect(guarded.stderr).toBe('');
        expect(guarded.status).toBe(0);
        expect(JSON.parse(readFileSync(join(dir, 'guarded.result'), 'utf8'))).toEqual(staged);
        expect(readFileSync(join(out, key), 'utf8')).toBe(text);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}, 60000);

test('managed update after retirement can be verified and reversed after a failed combined view', () => {
    const state = structuredClone(snapshot);
    state.combined = body;
    for (const mode of ['redirect', 'retired'] as const) {
        for (const i of [0, 1, 2]) step(state, i, mode);
    }
    for (const s of state.sources) {
        s.original = structuredClone(template);
        s.originalHash = fingerprint(s.original);
        s.current = structuredClone(state.staged);
    }
    expect(prepare(state).dashboard!.Resources).toBeDefined();
    state.combined = null;
    step(state, 0, 'redirect');
    state.sources[1].current.Metadata.AiOperationsTargets[1].mode = 'redirect';
    expect(() => prepare(state, { name: names[1], mode: 'redirect' })).toThrow();
}, 60000);
