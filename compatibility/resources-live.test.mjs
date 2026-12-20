import assert from 'node:assert/strict';
import test from 'node:test';
import { commandSchema } from '../dist/src/commands.js';
import { live } from './resources/live.mjs';
import { identify, resume } from './resources/run.mjs';

function fixture(fault = '', profile = 'storage', previous) {
  const mmkv = profile === 'storage';
  const roots = ['/copy/1', '/copy/2', '/copy/3'];
  const versions = { '@react-native-async-storage/async-storage': '2.2.0',
    ...(mmkv && { 'react-native-mmkv': '4.3.2', 'react-native-nitro-modules': '0.37.2' }) };
  const start = { ok: true, op: 'start', key: 'a'.repeat(64), device: 'emulator-5554', platform: 'android',
    host: { selected: 'injected', requested: 'injected' }, appId: 'local.rnbox.injected', adapterVersion: 'test',
    modules: versions, hostRunId: previous ? 'new' : 'old' };
  const data = { profile, hash: 'e'.repeat(64), nonce: 'a'.repeat(16), versions, count: roots.length };
  const identity = identify(data, start, 'android', 'injected');
  const resources = { asyncStorage: 'isolated', mmkv: mmkv ? 'shared' : 'unsupported',
    files: 'shared', cookies: 'shared', network: 'shared' };
  if (fault === 'unknown') resources.asyncStorage = 'unknown';
  const host = { hostRunId: start.hostRunId, platform: 'android', buildKey: start.key, resources,
    sharedResources: Object.keys(resources).filter(key => resources[key] === 'shared') };
  const sessions = new Map();
  const counters = { hits: previous?.hits ?? 0, reads: 0 };
  const options = { roots, identity, http: { port: 9191, counters }, timeoutMs: 90000, previous };
  let shared = previous?.seed ?? null;
  let next = 0;
  let stale = false;
  const client = { async request(input) {
    const { op, project, name, target, testID, text, requireIsolated } = commandSchema.parse(input);
    const reply = { ok: true, op, hostRunId: host.hostRunId };
    if (op === 'list' && fault === 'changed' && next > 0) {
      return { ...reply, host: { ...host, hostRunId: 'different' }, sessions: [] };
    }
    if (op === 'list') return { ...reply, mode: 'managed', hostMode: 'injected', host, sessions: [...sessions.values()] };
    const resource = requireIsolated?.find(key => key !== 'asyncStorage');
    if (resource && !(fault === 'admit-' + op)) {
      return { ...reply, ...target, ok: false, error: { code: 'UNSUPPORTED', outcome: 'rejected',
        resources: fault === 'wrong-refusal' ? {} : { [resource]: resources[resource] } } };
    }
    if (op === 'create') {
      const sessionId = 's' + ++next;
      const slot = { ...reply, generation: 1, name, project, sessionId, requireIsolated,
        value: fault === 'retained' && next === 4 ? shared : null, count: 0 };
      sessions.set(sessionId, slot);
      return slot;
    }
    const slot = sessions.get(target.sessionId);
    assert.equal(target.generation, slot.generation);
    if (op === 'destroy') {
      if (fault === 'cleanup' && next === 4) throw new Error('secret');
      sessions.delete(slot.sessionId);
    } else if (op === 'reset') {
      slot.count = 0;
      if (fault === 'reset') slot.value = null;
      if (fault === 'lost') slot.requireIsolated = [];
      return { ...reply, nextGeneration: ++slot.generation };
    } else if (op === 'fill') {
      slot.config = text;
    } else if (op === 'press') {
      if (fault === 'stale' && !stale) {
        stale = true;
        return { ok: false, error: { code: 'STALE_REF', outcome: 'rejected' } };
      }
      if (fault === 'interrupted' && slot.count === 2) throw new Error('secret');
      if (testID === 'lab-write') shared = slot.value = 'v' + slot.config.split('.')[1];
      if (testID === 'lab-clear') shared = slot.value = null;
      const network = fault === 'cache' && counters.hits ? 'v1' : 'v' + ++counters.hits;
      counters.reads++;
      slot.data = { asyncStorage: fault === 'leak' ? shared : slot.value, network, cookies: fault === 'older' && testID === 'lab-read' ? 'v2' : shared,
        ...(mmkv && { mmkv: shared, defaultMMKV: fault === 'unexpected' ? 'secret' : shared }),
        ...(profile === 'relay-module' && { files: shared }) };
      slot.count++;
    } else if (op === 'wait') {
      if (testID === 'lab-config') assert.equal(text, slot.config);
      if (testID === 'lab-id') assert.equal(text, data.nonce);
      if (testID === 'lab-count') assert.equal(text, String(slot.count));
      return { ...reply, tree: { nodes: [{ testID: 'lab-result', text: JSON.stringify(slot.data) }] } };
    } else assert.fail(op);
    return reply;
  } };
  return { run: (seed = false) => live(client, { ...options, seed }), sessions, identity, data, start };
}

test('three concurrent runtimes, two MMKV IDs and a working AsyncStorage adapter', async () => {
  const { run, sessions } = fixture('stale');
  const report = await run();
  assert.equal(report.error, undefined);
  assert.equal(report.failed, false);
  assert.equal(report.probes.asyncStorage.crossReads, 0);
  assert.equal(report.probes.network.status, 'unverified');
  assert.equal(report.probes.files.status, 'unverified');
  assert.equal(report.controls.filter(step => step.status === 'rejected').length, 8);
  assert.ok(report.steps.some(step => step.slot === 3 && step.observed.mmkv === 'v2'));
  assert.ok(report.steps.some(step => step.stage === 'after-reset' && step.slot === 1 && step.generation === 2 &&
    step.observed.asyncStorage === 'v1' && step.observed.defaultMMKV === 'v3'));
  assert.ok(report.steps.some(step => step.stage === 'recreate' && step.slot === 4 && step.observed.asyncStorage === null));
  assert.equal(sessions.size, 0);
});

test('Relay control separates direct file access, cookie echo and HTTP cache reuse', async () => {
  const result = await fixture('cache', 'relay-module').run();
  assert.equal(result.failed, false);
  assert.equal(result.resources.mmkv, 'unsupported');
  for (const key of ['files', 'cookies', 'network']) assert.equal(result.probes[key].status, 'cross-read');
  assert.equal(result.probes.mmkv.status, 'unverified');
});

test('a real cross-write violates AsyncStorage isolation even when immediate write/read succeeds', async () => {
  const report = await fixture('leak').run();
  assert.ok(report.probes.asyncStorage.crossReads > 0);
  assert.equal(report.probes.asyncStorage.status, 'failed');
  assert.ok(report.steps.some(step => step.slot === 2 && step.observed.asyncStorage === 'v1'));
  assert.equal(report.failed, true);
});

test('incomplete probes and misleading errors never pass, including cleanup failures', async () => {
  for (const fault of ['reset', 'retained', 'lost', 'unknown', 'wrong-refusal', 'admit-create', 'admit-reset',
    'interrupted', 'unexpected', 'cleanup']) {
    const { run, sessions } = fixture(fault);
    const report = await run();
    assert.equal(report.failed, true, fault);
    assert.ok(!JSON.stringify(report).includes('secret'));
    if (fault === 'cleanup') assert.ok(report.cleanup.length);
    else assert.equal(sessions.size, 0, fault);
    if (fault.startsWith('admit')) assert.equal(report.error, 'UNEXPECTED_ADMISSION');
    if (fault === 'wrong-refusal') assert.equal(report.error, 'WRONG_REFUSAL');
    if (fault === 'unknown') assert.equal(report.error, 'DECLARATION_MISMATCH');
  }
});

test('a different host run cannot become a cleanup target', async () => {
  const { run, sessions } = fixture('changed');
  const report = await run();
  assert.equal(report.error, 'HOST_CHANGED');
  assert.deepEqual(report.cleanup, ['HOST_CHANGED']);
  assert.equal(sessions.size, 1);
});

test('restart uses the same project, device and build, reads before writing and requires a successful seed', async () => {
  const { run, identity, data, start } = fixture();
  const saved = await run(true);
  assert.equal(saved.failed, false);
  const current = { ...identity, hostRunId: 'new' };
  assert.throws(() => identify(data, start, 'android', 'managed'), /WRONG_START/);
  assert.throws(() => resume(identity, saved), /INCOMPLETE_SEED/);
  for (const change of [{ device: 'other' }, { key: 'b'.repeat(64) }, { nonce: 'wrong' }, { hash: 'changed' }]) {
    assert.throws(() => resume({ ...current, ...change }, saved), /WRONG_PREVIOUS_RUN/);
  }
  assert.throws(() => resume(current, { ...saved, seed: 'v1' }), /NO_SEED/);
  const again = await fixture('', 'storage', resume(current, saved)).run();
  assert.equal(again.failed, false);
  assert.equal(again.steps[0].action, 'read');
  assert.equal(again.steps[0].observed.mmkv, saved.seed);
  assert.equal(again.steps[0].observed.asyncStorage, null);
  assert.equal(again.steps[1].action, 'clear');
  assert.equal(again.probes.mmkv.restart, 'retained');
  assert.equal(again.probes.asyncStorage.restart, 'empty');
  assert.equal(again.probes.network.restart, 'miss');
  const cached = await fixture('cache', 'storage', resume(current, saved)).run();
  assert.equal(cached.probes.network.restart, 'hit');
  const older = await fixture('older', 'storage', resume(current, saved)).run();
  assert.equal(older.failed, true);
  assert.equal(older.probes.cookies.restart, 'stale');
  assert.deepEqual(older.steps[0].stale, ['cookies']);
  assert.equal(older.steps[0].observed.cookies, 'v2');
  assert.deepEqual(older.steps[0].failures, ['cookies']);
});
