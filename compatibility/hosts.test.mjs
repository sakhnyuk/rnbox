import test from 'node:test';
import assert from 'node:assert/strict';
import { hostAppId, selectHost } from '../dist/src/build/hosts.js';
import { analyze, connected } from './hosts/evidence.mjs';
import { matrix, markdown } from './hosts/report.mjs';

const options = { platform: 'android', profile: 'relay-module', requested: 'auto' };
const issue = { platform: 'android', stage: 'project', source: 'android', code: 'PROJECT_INCOMPATIBLE',
  retryable: false, reason: 'Manually registered package', hint: 'Use --host injected' };
function example(requested = 'auto') {
  const host = selectHost(requested, { managed: { ok: false, issue }, injected: { ok: true } });
  const common = { ok: true, platform: 'android', host, adapterVersion: 'android-1' };
  const doctor = { ...common, checks: [{ name: 'modules', ok: true, value: '{}' }] };
  const cold = { ...common, op: 'build', key: 'a'.repeat(64), cache: 'miss', bytes: 13,
    modules: {}, native: {}, appId: hostAppId.injected, artifact: 'secret' };
  const warm = { ...cold, cache: 'hit' };
  const start = { ...warm, op: 'start', hostRunId: 'run', device: 'emulator-1234' };
  return { doctor, cold, warm, start };
}

test('CLI and live list must identify the same adapter, artifact and host run', () => {
  const files = example();
  const row = analyze(options, files);
  assert.equal(row.selected, 'injected');
  assert(!JSON.stringify(row).includes('secret'));
  const list = { mode: 'managed', hostMode: 'injected', sessions: [],
    host: { platform: 'android', hostRunId: 'run', buildKey: files.start.key } };
  connected(row, list);
  for (const override of [{ mode: 'manual' }, { hostMode: 'managed' }, { sessions: [{}] },
    { host: { ...list.host, hostRunId: 'other' } }, { host: { ...list.host, buildKey: 'b'.repeat(64) } }]) {
    assert.throws(() => connected(row, { ...list, ...override }));
  }
  for (const [name, override] of [['warm', { key: 'b'.repeat(64) }], ['start', { appId: hostAppId.managed }],
    ['cold', { adapterVersion: '2' }], ['warm', { cache: 'miss' }], ['start', { platform: 'ios' }],
    ['start', { host: selectHost('auto', { managed: { ok: true }, injected: { ok: true } }) }]]) {
    assert.throws(() => analyze(options, { ...files, [name]: { ...files[name], ...override } }));
  }
});

test('Managed must refuse a manual package across all commands and give a next step', () => {
  const id = { ...options, requested: 'managed' };
  const { doctor } = example('managed');
  doctor.ok = false;
  doctor.checks = [{ name: 'project', ok: false, issue }];
  const bad = { ...issue, ok: false, host: doctor.host };
  const row = analyze(id, { doctor, cold: bad, start: bad });
  assert.equal(row.expectedRejection, true);
  const rejected = matrix([row]);
  assert.equal(rejected.failed, false);
  assert.equal(rejected.rows.filter(r => r.status === 'rejected').length, 1);
  assert(matrix([analyze(id, { doctor })]).rows.every(r => r.status === 'unverified'));
  assert.throws(() => analyze(id, { doctor, start: { ...bad, hint: '' } }));
  assert.throws(() => analyze(id, { doctor, start: { ...bad, code: 'BUILD_FAILED' } }));
  assert.equal(matrix([analyze({ ...id, profile: 'relay' }, { doctor, cold: bad, start: bad })]).failed, true);
});

test('post-selection failures and absent live results never qualify as support', () => {
  const { doctor, cold, warm } = example();
  const failure = { ...issue, ok: false, host: doctor.host, stage: 'build', code: 'BUILD_FAILED' };
  const run = analyze(options, { doctor, cold: failure });
  assert.equal(matrix([run]).failed, true);
  assert.throws(() => analyze(options, { doctor, cold: failure, warm }));
  assert.throws(() => analyze(options, { doctor, cold: { ...failure, host: example('managed').doctor.host } }));
  const data = matrix([analyze(options, { doctor, cold, warm })]);
  assert.equal(data.rows.length, 36);
  assert(data.rows.every(row => row.status === 'unverified'));
});

function measured(requested) {
  const key = (requested === 'managed' ? 'a' : 'b').repeat(64);
  return { ...options, requested, profile: 'relay', selected: requested, reason: 'explicit', adapterVersion: 'android-1',
    stages: { doctor: true, cold: true, warm: true, start: true }, hostRunId: requested,
    key, hash: 'c'.repeat(64), device: 'emulator-1234', versions: { react: '19.3.0' },
    live: { stage: 'complete', limits: [], readyMs: [1, 2, 3] } };
}
function observations({ key, hostRunId }) {
  const memory = hostRunId === 'managed' ? { main: 12, injected: null } : { main: null, injected: 17 };
  return { key, hostRunId, samples: { conditions: 'debug', ordinaryWindow: false, coldMs: 200, warmMs: 3,
    startMs: 20, memoryKiB: { empty: memory, one: memory, two: memory, afterDestroy: memory } } };
}

test('compare matching runs only, retain RSS/PSS totals and require separate external evidence', () => {
  const a = measured('managed');
  const b = measured('injected');
  const notes = [observations(a), observations(b)];
  let data = matrix([a, b], notes);
  assert.equal(data.rows.filter(r => r.status === 'verified').length, 1);
  assert.equal(data.comparisons[0].paired, true);
  assert.equal(data.comparisons[0].injected[0].memoryKiB.two.total, 17);
  assert.match(markdown(data), /pss 17/);
  Object.assign(notes[1], { ordinary: 'launch.log', release: 'release.log' });
  data = matrix([a, b], notes);
  assert.equal(data.rows.filter(r => r.status === 'verified').length, 2);
  assert.throws(() => matrix([a, { ...b, key: a.key }]));
  assert.throws(() => matrix([a, b], [{ ...notes[0], key: b.key }]));
  assert.throws(() => matrix([a, a]));
  assert(matrix([a, { ...b, device: 'other' }], notes).comparisons.every(g => !g.paired));
  const window = notes[1].samples;
  window.ordinaryWindow = true;
  window.memoryKiB.two.main = 12;
  const comparison = matrix([a, b], notes).comparisons[0];
  assert.equal(comparison.paired, false);
  assert.equal(comparison.withOrdinaryWindow[0].memoryKiB.two.total, 29);
  notes[1].samples.memoryKiB.two.injected = null;
  assert.throws(() => matrix([a, b], notes));
});

test('same adapter and source require the same key for auto and explicit, plugin needs external evidence', () => {
  const first = measured('managed');
  const auto = { ...first, requested: 'auto', reason: 'standard', hostRunId: 'other' };
  assert.doesNotThrow(() => matrix([first, auto]));
  assert.throws(() => matrix([first, { ...auto, key: 'd'.repeat(64) }]), /KEY_CHANGED/);
  const plugin = { ...first, profile: 'expo-plugin' };
  const note = { hostRunId: plugin.hostRunId, key: plugin.key, plugin: 'manifest.log' };
  assert.equal(matrix([plugin]).rows.filter(row => row.status === 'verified').length, 0);
  assert.equal(matrix([plugin], [note]).rows.filter(row => row.status === 'verified').length, 1);
  assert.throws(() => matrix([plugin], [{ ...note, plugin: '../outside' }]));
  plugin.live.limits.push('partial');
  assert.equal(matrix([plugin], [note]).rows.filter(row => row.status === 'limited').length, 1);
});

test('invalid project or lock is not proof of an expected adapter rejection', () => {
  const id = { ...options, requested: 'managed' };
  const { doctor } = example('managed');
  const failure = { ...issue, code: 'VERSION_MISMATCH' };
  const invalid = { ok: false, issue: failure };
  const host = { ...doctor.host, reason: 'invalid-project', candidates: { managed: invalid, injected: invalid } };
  const bad = { ...failure, ok: false, host };
  const row = analyze(id, { doctor: { ...doctor, ok: false, host, checks: [{ name: 'project', ...invalid }] },
    cold: bad, start: bad });
  assert.equal(row.expectedRejection, false);
  assert.equal(matrix([row]).failed, true);
});

test('both modes unavailable fail the matrix and auto reports the injected blocker', () => {
  const blocker = { ...issue, reason: 'Source conflict', hint: 'Resolve the conflict' };
  for (const requested of ['injected', 'auto']) {
    const { doctor } = example(requested);
    doctor.ok = false;
    doctor.host = selectHost(requested, { managed: { ok: false, issue }, injected: { ok: false, issue: blocker } });
    doctor.checks = [{ name: 'project', ok: false, issue: blocker }];
    const bad = { ...blocker, ok: false, host: doctor.host };
    const row = analyze({ ...options, profile: 'full', requested }, { doctor, cold: bad, start: bad });
    assert.equal(row.expectedRejection, false);
    assert.equal(matrix([row]).failed, true);
  }
});
