import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeEmbedded, capabilities, planEmbedded, type Observations } from '../src/embedded-setup/index.js';
import { fixture } from './emb-setup-fixture.js';

test('embedded setup finds native integration points independently of the Managed catalog', async t => {
  const { root, application } = fixture(t);
  const report = await analyzeEmbedded({ project: root });
  assert.equal(report.version, 1);
  assert.equal(report.js?.component, 'Example', JSON.stringify(report.checks));
  assert.equal(report.android.input?.application, application, JSON.stringify(report.android.checks));
  assert.equal(report.android.input.applicationId, 'org.example.app');
  assert.equal(report.android.input.namespace, 'org.example');
  assert.equal(report.ios.input?.scheme, 'Shared', JSON.stringify(report.ios.checks));
  assert.equal(report.ios.input.pods, 'pending');
  assert.equal(report.ios.input.scene, 'ios/App/SceneDelegate.swift');
  for (const platform of ['android', 'ios'] as const) {
    assert.ok(report[platform].operations.every(o => o.configuration === 'candidate' && o.live === 'unknown'));
    const diagnostic = planEmbedded(report, { platform, operations: ['errors', 'network'] });
    assert.equal(diagnostic.state, 'candidate');
    assert.deepEqual(diagnostic.adapter?.policy, { capabilities: ['network', 'errors'], testData: false });
    assert.deepEqual(diagnostic.adapter.observers, ['xhr', 'exceptions']);
    const form = planEmbedded(report, { platform, operations: ['press', 'fill', 'wait'] });
    assert.deepEqual(form.adapter?.policy, { capabilities: ['inspect', 'press', 'fill'], testData: false });
    assert.deepEqual(form.adapter.observers, []);
    assert.ok(!form.changes.some(c => c.path === 'metro.config.js'));
    const full = planEmbedded(report, { platform, operations: [...capabilities], testData: true });
    assert.deepEqual(full.adapter?.policy, { capabilities: [...capabilities], testData: true });
    assert.equal(full.adapter.build, 'Debug');
    assert.equal(full.adapter.native.platform, platform);
    assert.ok(full.adapter.observers.includes('recorder'));
    assert.ok(full.verify.length && full.changes.every(c => c.undo && !c.path.startsWith(platform === 'ios' ? 'android/' : 'ios/')));
    assert.ok(!JSON.stringify(full).includes(root));
  }
});

test('unknown structure and ambiguous devices provide no proposed edits', async t => {
  const { root, file } = fixture(t);
  file('ios/Podfile', 'target "Unknown" do\nend');
  const report = await analyzeEmbedded({ project: root }, { devices: { android: ['a', 'b'] } });
  for (const platform of ['android', 'ios'] as const) {
    const plan = planEmbedded(report, { platform, operations: ['inspect'] });
    assert.equal(plan.state, 'blocked');
    assert.ok(plan.blockers.length);
    assert.equal(plan.adapter, undefined);
    assert.deepEqual(plan.changes, []);
  }
});

test('explicit device selection and live evidence stay scoped to one platform and operation', async t => {
  const { root } = fixture(t);
  const probes: Observations = {
    devices: { android: ['one', 'two'], ios: [] },
    tools: { java: '21.0.2', npm: '11.20.0', xcode: '27.3', cocoaPods: '1.17.0' },
    live: { android: { press: 'verified', inspect: 'unavailable' } },
  };
  const report = await analyzeEmbedded({ project: root, devices: { android: 'two' } }, probes);
  assert.equal(report.android.device.value, 'explicit');
  assert.equal(report.android.operations.find(op => op.operation === 'press')?.live, 'verified');
  assert.equal(report.android.operations.find(op => op.operation === 'inspect')?.live, 'unavailable');
  assert.equal(report.ios.device.state, 'limited');
  assert.ok(report.ios.operations.every(op => op.live === 'unknown'));
  const missing = await analyzeEmbedded({ project: root, devices: { android: 'missing' } }, probes);
  assert.equal(planEmbedded(missing, { platform: 'android', operations: ['press'] }).state, 'blocked');
});

test('wait stays local, test data is opt-in, and owners or profile have distinct sources', async t => {
  const { root } = fixture(t);
  const report = await analyzeEmbedded({ project: root });
  const wait = planEmbedded(report, { platform: 'ios', operations: ['wait'] });
  assert.deepEqual(wait.reasons, [{ capability: 'inspect', source: 'selector' }]);
  assert.deepEqual(wait.adapter?.policy, { capabilities: ['inspect'], testData: false });
  assert.deepEqual(planEmbedded(report, { platform: 'ios', operations: ['owners'] }).adapter?.observers, ['fiber', 'jsx']);
  assert.deepEqual(planEmbedded(report, { platform: 'android', operations: ['profile'] }).adapter?.observers,
    ['fiber', 'jsx', 'recorder']);
  assert.equal(planEmbedded(report, { platform: 'android', operations: ['errors'], testData: true }).adapter?.policy.testData, false);
});
