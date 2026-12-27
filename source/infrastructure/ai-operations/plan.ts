// SPDX-License-Identifier: Apache-2.0
// Pure template operations. No deployment clients or credentials.
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';

export type Json = Record<string, any>;
export const names = ['Expense Reconciliation', 'Spend', 'Resident Assistant'] as const;
export type Workload = (typeof names)[number];
export type Mode = 'standalone' | 'redirect' | 'retired';
export interface Target {
    name: Workload;
    stackId: string;
    mode: Mode;
}
export const destination = 'ai-operations';
const output = 'CloudwatchDashboardUrl';
const deploy = 'DeployCustomDashboard';
const enabled = { 'Fn::Equals': [{ 'Fn::FindInMap': ['FeaturesToDeploy', 'Deploy', 'CustomDashboard'] }, 'Yes'] };
const equal = (a: unknown, b: unknown, message: string) => assert(fingerprint(a) === fingerprint(b), message);

export function fingerprint(value: unknown): string {
    const canonical = JSON.stringify(value, (_, item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
        return Object.fromEntries(
            Object.keys(item)
                .sort()
                .map((k) => [k, item[k]])
        );
    });
    return createHash('sha256').update(canonical).digest('hex');
}

export function validateTargets(targets: Target[], account: string): void {
    assert(/^\d{12}$/.test(account), 'Invalid account');
    equal(
        targets.map((t) => t.name).sort(),
        [...names].sort(),
        'Expected each of the three approved applications once'
    );
    assert(new Set(targets.map((t) => t.stackId)).size === names.length, 'Duplicate stack');
    assert(
        !targets.some((t) => t.mode === 'retired') || targets.every((t) => t.mode !== 'standalone'),
        'Redirect all links before retirement. Restore all originals before reverting links'
    );
    for (const t of targets) {
        equal(Object.keys(t).sort(), ['mode', 'name', 'stackId'], 'Unexpected target fields');
        assert(['standalone', 'redirect', 'retired'].includes(t.mode), 'Invalid mode');
        const prefix = 'arn:aws:cloudformation:us-east-1:' + account + ':stack/';
        assert(
            t.stackId.startsWith(prefix) &&
                /^[a-zA-Z][\w-]*\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(t.stackId.slice(prefix.length)),
            'Expected an exact stack ARN in the approved account and region'
        );
    }
}

export function dashboardKey(template: Json): string {
    const ids = Object.keys(template.Resources).filter(
        (k) => template.Resources[k].Type === 'AWS::CloudWatch::Dashboard'
    );
    assert(ids.length === 1, 'Expected one use-case dashboard');
    const id = ids[0];
    const dashboard = template.Resources[id];
    assert(dashboard.Condition === deploy && dashboard.DeletionPolicy === 'Delete', 'Unexpected dashboard lifecycle');
    equal(template.Conditions[deploy], enabled, 'Dashboard condition changed');
    assert(template.Mappings.FeaturesToDeploy.Deploy.CustomDashboard === 'Yes', 'Unexpected feature mapping');
    equal(
        template.Outputs[output],
        {
            Value: {
                'Fn::Join': [
                    '',
                    [
                        'https://',
                        { Ref: 'AWS::Region' },
                        '.console.aws.amazon.com/cloudwatch/home?region=',
                        { Ref: 'AWS::Region' },
                        '#dashboards/dashboard/',
                        { Ref: id }
                    ]
                ]
            }
        },
        'Unexpected URL or export'
    );
    const rest = structuredClone(template);
    delete rest.Resources[id];
    delete rest.Outputs[output];
    delete rest.Conditions[deploy];
    const remaining = JSON.stringify(rest);
    assert(!remaining.includes(id) && !remaining.includes(deploy), 'Additional dashboard consumer');
    assert(remaining.split('"CustomDashboard"').length === 2, 'Shared feature flag');
    return id;
}

// Each local candidate starts with the exact, verified standalone root. Never substitute a fresh synth.
export function migration(original: Json, mode: Mode): Json {
    dashboardKey(original);
    const result = structuredClone(original);
    assert(['standalone', 'redirect', 'retired'].includes(mode), 'Invalid mode');
    if (mode !== 'standalone') result.Outputs[output].Value['Fn::Join'][1][5] = destination;
    if (mode === 'retired') result.Mappings.FeaturesToDeploy.Deploy.CustomDashboard = 'No';
    return result;
}

export function transition(current: Mode, next: Mode): void {
    const modes = ['standalone', 'redirect', 'retired'];
    assert(
        modes.includes(current) && modes.includes(next) && Math.abs(modes.indexOf(current) - modes.indexOf(next)) <= 1,
        'Restore or redirect before switching links'
    );
}

const marker = 'AiOperationsTargets';

// Managed updates always use the shared AgentBuilderStack template. Scope its exceptions
// by immutable CloudFormation stack ID. New or recreated stacks take the original branch.
export function managed(template: Json, targets: Target[], account: string): Json {
    validateTargets(targets, account);
    dashboardKey(template);
    const result = structuredClone(template);
    assert(
        !result.Metadata?.[marker] && !JSON.stringify(result).includes('AiOperationsSelected'),
        'Expected pristine shared template'
    );
    const selected = targets.filter((t) => t.mode !== 'standalone');
    if (!selected.length) return result;
    const match = (items: Target[]) => {
        const predicates = items.map((t) => ({ 'Fn::Equals': [{ Ref: 'AWS::StackId' }, t.stackId] }));
        return predicates.length === 1 ? predicates[0] : { 'Fn::Or': predicates };
    };
    // Require the existing CDK metadata container so removing the registry is lossless.
    assert(result.Metadata && Object.keys(result.Metadata).length, 'Missing original CDK metadata');
    result.Metadata[marker] = structuredClone(targets);
    result.Conditions.AiOperationsSelected = match(selected);
    const retired = selected.filter((t) => t.mode === 'retired');
    if (retired.length) {
        result.Conditions[deploy] = { 'Fn::And': [enabled, { 'Fn::Not': [match(retired)] }] };
    }
    const parts = result.Outputs[output].Value['Fn::Join'][1];
    parts[5] = { 'Fn::If': ['AiOperationsSelected', destination, parts[5]] };
    return result;
}

// Restore the exact unmodified shared template before creating a new approved registry.
export function standalone(previous: Json, account: string): Json {
    const registry = previous.Metadata?.[marker];
    if (registry === undefined) return previous;
    validateTargets(registry, account);
    const base = structuredClone(previous);
    delete base.Metadata[marker];
    delete base.Conditions.AiOperationsSelected;
    base.Conditions[deploy] = enabled;
    const id = Object.keys(base.Resources).find((k) => base.Resources[k].Type === 'AWS::CloudWatch::Dashboard');
    base.Outputs[output].Value['Fn::Join'][1][5] = { Ref: id };
    equal(managed(base, registry, account), previous, 'Previous dashboard exceptions changed unexpectedly');
    return base;
}

// A later application update may already have consumed a conditional shared template.
// Verify the mode for this exact stack, even if siblings have moved on since that update.
export function verifyCurrent(current: Json, original: Json, target: Target, account: string): void {
    const registry: Target[] | undefined = current.Metadata?.[marker];
    if (registry === undefined) {
        equal(current, migration(original, target.mode), 'Unexpected application template change');
        return;
    }
    equal(standalone(current, account), original, 'Pin and review the updated application root');
    const entry = registry.find((t) => t.stackId === target.stackId);
    assert(entry && entry.name === target.name && entry.mode === target.mode, 'Managed application mode mismatch');
}

export function carryForward(previous: Json, fresh: Json, account: string): Json {
    const targets = previous.Metadata?.[marker];
    if (targets === undefined) {
        assert(!JSON.stringify(previous).includes('AiOperationsSelected'), 'Missing registry');
        return fresh;
    }
    const base = standalone(previous, account);
    equal(
        base.Resources[dashboardKey(base)].Properties,
        fresh.Resources[dashboardKey(fresh)].Properties,
        'Dashboard definition changed. Regenerate and verify the combined view before staging'
    );
    return managed(fresh, targets, account);
}
