import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { describe, subtract, type Change } from '../src/embedded-setup/changes.js';
import { fixture } from './emb-setup-fixture.js';
import { traceFixture } from './emb-contract-trace-fixture.js';

const ios: {
  traceScene(before: string, component: string): string;
  tracePolicy(input: unknown): { version: number, policy: object, comparison: object };
} = await import(resolve('experiments/embedded/ios/index.mjs'));

test('iOS v4 keeps the original Release declaration and can remove each Debug insertion exactly', t => {
  const path = 'ios/App/SceneDelegate.swift';
  const source = fixture(t).read(path);
  for (const eol of ['\n','\r\n']) {
    const before = (source + '\n').replaceAll('\n',eol);
    const after = ios.traceScene(before, 'Example');
    const change: Change = { path, before, after };
    const entry = describe(change, 0o644);
    assert.equal(subtract(after, entry), before);
    assert.equal(subtract('// local\n' + after, entry), '// local\n' + before);
    assert.ok(after.includes(before.slice(before.indexOf('class SceneDelegate'))));
    assert.equal(after.split('RNBoxEmbeddedAttach(').length, 2);
    assert.throws(() => subtract(after.replace('RNBoxTraceFactory','Different'), entry));
    assert.throws(() => ios.traceScene(after, 'Example'));
    assert.throws(() => ios.traceScene(before.replace('delegate: self','delegate: other'), 'Example'));
    assert.throws(() => ios.traceScene(before, 'Other'));
  }
});

test('iOS v4 validates the complete policy before deriving its legacy comparison', () => {
  const input = traceFixture('ios').config;
  const policy = input.installation.policy;
  const result = ios.tracePolicy(input);
  assert.equal(result.version, 4);
  assert.deepEqual(result.policy, policy);
  assert.deepEqual(result.comparison, { ...policy, networkInspector: { ...policy.networkInspector,
    routes: policy.networkInspector.routes.map(({extensions, ...rule}) => rule) } });
  assert.throws(() => ios.tracePolicy({ ...input, version:3 }));
  const bad = structuredClone(input);
  bad.installation.policy.networkInspector.routes[0]!.extensions = ['transport','transport'];
  assert.throws(() => ios.tracePolicy(bad));
});
