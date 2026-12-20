import assert from 'node:assert/strict';
import test from 'node:test';

// The standalone runner stays outside the published SDK, like examples/relay.mjs.
const load = (name: string) => import(new URL('../../compatibility/' + name + '.mjs', import.meta.url).href);
const { select, ordinary, builds } = await load('contract');
const control = { package: 'react-native', operation: 'commit', evidence: 'state', requires: [], result: 'input' };
const contract = {
  schemaVersion: 1, versions: { 'react-native': '0.88.2' },
  profiles: Object.fromEntries(['minimal', 'navigation', 'storage', 'animation', 'rendering', 'full']
    .map(key => [key, ['control']])),
  scenarios: { control },
};
const spec = select(contract, 'minimal', 'android');
const item = { id: 'control', input: 'a1', observed: 'a1', status: 'passed', evidence: 'control.txt' };
const baseline = { ...spec, schemaVersion: 1, source: 'ordinary', cases: [item],
  build: { clean: 'passed', cache: 'passed', evidence: 'build.log' }, launch: 'passed' };
const cold = { ok: true, op: 'build', platform: 'android', key: 'a'.repeat(64), bytes: 42,
  modules: {}, native: {}, cache: 'miss', artifact: '/private/app.apk' };
const warm = { ...cold, cache: 'hit' };

test('Playground data cannot supply paths, commands or unresolved dependencies', () => {
  for (const change of [{ package: '../outside' }, { requires: ['missing'] }, { operation: 'node ./run' }]) {
    assert.throws(() => select({ ...contract, scenarios: { control: { ...control, ...change } } }, 'minimal', 'ios'));
  }
  assert.throws(() => select(contract, 'unknown', 'android'));
  assert.throws(() => select(contract, 'minimal', 'web'));
});

test('ordinary evidence is versioned and scoped, failed observations cannot pass', () => {
  assert.equal(ordinary(baseline, spec).cases.length, 1);
  for (const change of [{ source: 'example' }, { platform: 'ios' }, { versions: {} }, { profile: 'full' },
    { cases: [item, item] }, { cases: [{ ...item, observed: 'old' }] }]) {
    assert.throws(() => ordinary({ ...baseline, ...change }, spec));
  }
});

test('require miss then hit for the same artifact, key and native dependencies', () => {
  assert.equal(builds(cold, warm, spec).key, cold.key);
  assert.ok(!('artifact' in builds(cold, warm, spec)));
  for (const change of [{ key: 'b'.repeat(64) }, { platform: 'ios' }, { cache: 'miss' },
    { modules: { foo: '1.0.0' } }, { bytes: 43 }]) {
    assert.throws(() => builds(cold, { ...warm, ...change }, spec));
  }
  const broken = { modules: { foo: '1.0.0' },
    native: { foo: { version: '1.0.0', requires: ['missing'], codegen: null } } };
  assert.throws(() => builds({ ...cold, ...broken }, { ...warm, ...broken }, spec));
});

const { matrix, markdown } = await load('report');
test('a build failure reports stage and code without treating it as a library failure', () => {
  const issue = { ok: false, stage: 'build', code: 'BUILD_FAILED', platform: 'android', reason: 'private' };
  const build = builds(issue, undefined, spec);
  const data = matrix({ spec, build, probes: [] });
  assert.equal(data.rows[0].status, 'unverified');
  assert.match(markdown(data), /BUILD_FAILED/);
  assert.doesNotMatch(JSON.stringify(data), /private/);
  assert.equal(builds(cold, issue, spec).cache, 'failed');
});
const complete = { id: 'control', hidden: true, hmr: true, screenshot: {}, lifecycle: true, cleanup: [] };
const run = { sessions: 2, spec, build: builds(cold, warm, spec), host: { sharedResources: [] }, baseline, probes: [complete] };

test('no support claim on build, missing baseline, partial lifecycle, or skipped HMR', () => {
  assert.equal(matrix(run).rows[0].status, 'verified');
  for (const change of [{ probes: [] }, { probes: [{ ...complete, hmr: false }] }, { baseline: undefined },
    { probes: [{ ...complete, cleanup: [{ code: 'TIMEOUT' }] }] },
    { baseline: { ...baseline, cases: [] } }, { build: undefined }, { host: undefined }]) {
    assert.equal(matrix({ ...run, ...change }).rows[0].status, 'unverified');
  }
  assert.match(markdown(matrix({ ...run, probes: [] })), /не проверено/);
});

test('declared MMKV sharing, observed leakage and AsyncStorage adapter are independent fields', () => {
  function summary(id: string, sharedData: boolean) {
    const name = 'storage-package';
    const data = matrix({ ...run, host: { sharedResources: ['mmkv'] },
      spec: { ...spec, cases: [{ id, package: name, evidence: 'storage' }] },
      build: { ...run.build, native: { [name]: {} } }, baseline: { ...baseline, cases: [{ ...item, id }] },
      probes: [{ ...complete, id, sharedData }] });
    return data.rows[0];
  }
  const mmkv = summary('mmkv', false);
  assert.equal(mmkv.status, 'limited');
  assert.equal(mmkv.declaredShared, true);
  assert.equal(mmkv.observedShared, false);
  assert.equal(summary('mmkv', true).observedShared, true);
  const broken = summary('async-storage', true);
  assert.equal(broken.status, 'incompatible');
  assert.equal(broken.adapter, 'session-memory');
});

test('a larger build cannot prove a minimal profile, even when both keys agree', () => {
  const extra = { modules: { foo: '1.0.0' }, native: { foo: { version: '1.0.0', requires: [], codegen: null } } };
  assert.throws(() => builds({ ...cold, ...extra }, { ...warm, ...extra }, spec));
});

test('ordinary evidence requires the exact React version and package set', () => {
  const versions = { ...contract.versions, react: '19.3.0' };
  const profile = select({ ...contract, versions }, 'minimal', 'android');
  ordinary({ ...baseline, versions }, profile);
  for (const change of [{ react: '19.2.0' }, { extra: '1.0.0' }]) {
    assert.throws(() => ordinary({ ...baseline, versions: { ...versions, ...change } }, profile));
  }
});

test('a passed operation cannot certify a missing or failed prerequisite', () => {
  const cases = [{ ...control, id: 'sheet', requires: ['motion'] }, { ...control, id: 'motion' }];
  const input = { ...run, spec: { ...spec, cases },
    baseline: { ...baseline, cases: cases.map(c => ({ ...item, id: c.id })) },
    probes: cases.map(c => ({ ...complete, id: c.id })) };
  assert.equal(matrix(input).rows[0].status, 'verified');
  for (const extra of [[], [{ ...complete, id: 'motion', error: { code: 'TIMEOUT' } }]]) {
    const row = matrix({ ...input, probes: [input.probes[0], ...extra] }).rows[0];
    assert.equal(row.status, 'unverified');
    assert.ok(row.missing.includes('requires:motion'));
  }
});

test('undeclared shared MMKV and persistent session storage break isolation', () => {
  for (const id of ['mmkv', 'async-storage']) {
    const data = matrix({ ...run, spec: { ...spec, cases: [{ ...control, id }] },
      probes: [{ ...complete, id, sharedData: id === 'mmkv', persisted: id === 'async-storage' }] });
    assert.equal(data.rows[0].status, 'incompatible');
  }
});
