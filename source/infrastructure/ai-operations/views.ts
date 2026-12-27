// SPDX-License-Identifier: Apache-2.0
import { strict as assert } from 'node:assert';
import { App, DefaultStackSynthesizer, Stack, aws_cloudwatch as cloudwatch } from 'aws-cdk-lib';
import { dashboardKey, destination, fingerprint, Json, names, Workload } from './plan';

export interface Bindings {
    parameters: Record<string, string>;
    physical: Record<string, { type: string; id: string }>;
}

// Only the intrinsics and non-secret bindings used by the CDK use-case charts are supported.
export function render(template: Json, bindings: Bindings): Json {
    const { parameters, physical } = bindings;
    assert(parameters.UseCaseUUID, 'Missing use case identifier');
    function id(key: string, allowed: string[]): string {
        const item = physical[key];
        assert(
            item?.id && template.Resources[key].Type === item.type && allowed.includes(item.type),
            'Missing or mismatched chart resource'
        );
        return item.id;
    }
    function resolve(node: any): any {
        if (typeof node === 'string' || typeof node === 'number') return node;
        assert(node && Object.keys(node).length === 1, 'Unexpected dashboard value');
        const op = Object.keys(node)[0];
        const v = node[op];
        switch (op) {
            case 'Ref':
                if (v === 'AWS::Region') return 'us-east-1';
                if (['ExistingCognitoUserPoolId', 'ExistingCognitoUserPoolClient', 'UseCaseUUID'].includes(v)) {
                    assert(typeof parameters[v] === 'string', 'Missing chart parameter');
                    return parameters[v];
                }
                return id(v, ['AWS::Cognito::UserPool', 'AWS::ApiGatewayV2::Api']);
            case 'Fn::GetAtt':
                assert(v[1] === 'ClientId', 'Unexpected client attribute');
                return id(v[0], ['AWS::Cognito::UserPoolClient']);
            case 'Fn::If': {
                const condition = template.Conditions[v[0]];
                assert(
                    ['ExistingCognitoUserPoolId', 'ExistingCognitoUserPoolClient'].some(
                        (p) => fingerprint(condition) === fingerprint({ 'Fn::Equals': [{ Ref: p }, ''] })
                    ),
                    'Unknown chart condition'
                );
                return resolve(resolve(condition['Fn::Equals'][0]) === '' ? v[1] : v[2]);
            }
            case 'Fn::Split':
                return resolve(v[1]).split(v[0]);
            case 'Fn::Select': {
                const i = Number(v[0]);
                const items = resolve(v[1]);
                assert(Number.isInteger(i) && i >= 0 && i < items.length, 'Chart index outside range');
                return items[i];
            }
            case 'Fn::Join':
                return v[1].map(resolve).join(v[0]);
            default:
                throw new Error('Unsupported dashboard dependency');
        }
    }
    return JSON.parse(resolve(template.Resources[dashboardKey(template)].Properties.DashboardBody));
}

export function combine(boards: Record<Workload, Json>): Json {
    const widgets: Json[] = [];
    const titles = new Set<string>();
    const cells = new Set<string>();
    let offset = 0;
    let defaults: Json | undefined;
    assert(Object.keys(boards).length === names.length, 'Unexpected source count');
    for (const name of names) {
        const { widgets: charts, ...options } = boards[name];
        defaults ??= options;
        assert(
            fingerprint(options) === fingerprint(defaults) && charts.length === 15,
            'Unexpected defaults or chart count'
        );
        let rows = 0,
            expressions = 0,
            height = 0;
        for (const chart of charts) {
            const item = structuredClone(chart);
            const { properties, width, height: h, x, y } = item;
            assert(
                item.type === 'metric' &&
                    properties.region === 'us-east-1' &&
                    properties.title &&
                    properties.metrics.length,
                'Unexpected chart'
            );
            assert(
                [x, y, width, h].every(Number.isInteger) &&
                    x >= 0 &&
                    y >= 0 &&
                    width > 0 &&
                    h > 0 &&
                    x + width <= 24 &&
                    h <= 1000,
                'Invalid chart bounds'
            );
            item.y += offset;
            for (let i = x; i < x + width; i++) {
                for (let j = item.y; j < item.y + h; j++) {
                    const cell = i + ':' + j;
                    assert(!cells.has(cell), 'Overlapping charts');
                    cells.add(cell);
                }
            }
            properties.title = name + ' · ' + properties.title;
            assert(!titles.has(properties.title), 'Duplicate chart title');
            titles.add(properties.title);
            height = Math.max(height, y + h);
            rows += properties.metrics.length;
            expressions += properties.metrics.filter((r: Json[]) => r[0]?.expression).length;
            widgets.push(item);
        }
        assert(rows === 66 && expressions === 3, 'Metric or expression count changed');
        offset += height;
    }
    return { ...defaults, widgets };
}

// Separate root, no cross-stack references and no additional deployment assets.
export function dashboardStack(body: Json): Json {
    const app = new App({ autoSynth: false, analyticsReporting: false });
    const stack = new Stack(app, 'AiOperations', {
        synthesizer: new DefaultStackSynthesizer({ generateBootstrapVersionRule: false })
    });
    new cloudwatch.CfnDashboard(stack, 'Combined', {
        dashboardName: destination,
        dashboardBody: JSON.stringify(body)
    });
    const template = app.synth().getStackArtifact(stack.artifactId).template;
    const resources = Object.values(template.Resources) as Json[];
    assert(resources.length === 1 && resources[0].Type === 'AWS::CloudWatch::Dashboard', 'Unexpected resource');
    assert(
        fingerprint(JSON.parse(resources[0].Properties.DashboardBody)) === fingerprint(body),
        'Dashboard changed during synth'
    );
    return template;
}
