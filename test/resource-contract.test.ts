import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { commandSchema } from '../src/commands.js';
import { helloSchema, requestSchema, responseSchema } from '../src/protocol.js';
import { resourceMap, unmetResources } from '../src/resource-protocol.js';

const example = JSON.parse(readFileSync(new URL('../../examples/resources.json', import.meta.url), 'utf8'));
const header: string = example.upgrade['X-RNBox-Resources'];
const hello = helloSchema.parse(example.hello);

test('upgrade and local commands add isolation without changing v1 JSON frames', () => {
  const resources = resourceMap(hello.sharedResources, [header]);
  assert.deepEqual(resources, example.resources);
  assert.ok(Object.isFrozen(resources));
  const create = commandSchema.parse(example.create);
  const reset = commandSchema.parse(example.reset);
  assert.ok(create.op === 'create' && reset.op === 'reset');
  assert.equal(unmetResources(resources, create.requireIsolated!), undefined);
  assert.deepEqual(unmetResources(resources, reset.requireIsolated!), example.refusal.error.resources);
  assert.ok(!helloSchema.safeParse({ ...hello, resources }).success);
  assert.ok(!responseSchema.safeParse(example.refusal).success);
  const { ok, error, ...address } = example.refusal;
  assert.ok(!requestSchema.safeParse({ ...address, timeoutMs: 100, requireIsolated: ['mmkv'] }).success);
  for (const requireIsolated of [[], ['files', 'files'], ['other'], 'mmkv', null]) {
    assert.equal(commandSchema.safeParse({ ...create, requireIsolated }).success, false);
    assert.equal(commandSchema.safeParse({ ...reset, requireIsolated }).success, false);
  }
  assert.ok(!commandSchema.safeParse({ ...reset, op: 'destroy' }).success);
});

test('legacy, future and invalid resource declarations never imply isolation', () => {
  const shared = hello.sharedResources;
  for (const headers of [[], ['2;asyncStorage=isolated'], ['2;scope=session-v2'], ['2;']]) {
    assert.deepEqual(resourceMap(['extra', 'cookies'], headers),
      { asyncStorage: 'unknown', mmkv: 'unknown', files: 'unknown', cookies: 'shared', network: 'unknown' });
  }
  const missing = header.replace('mmkv=shared', 'mmkv=unsupported');
  const noMMKV = shared.filter(key => key !== 'mmkv');
  assert.equal(resourceMap(noMMKV, [missing]).mmkv, 'unsupported');
  assert.throws(() => resourceMap(noMMKV, [header]));
  for (const key of shared) {
    assert.throws(() => resourceMap(shared.filter(other => key !== other),
      [header.replace(key + '=shared', key + '=isolated')]));
  }
  for (const headers of [[header, header], [''], ['1'], [missing], [header + ';files=shared'],
    [header.slice(0, 40)], [header.replace('cookies', 'files')], [header.replace('cookies', '__proto__')],
    [header.replace('isolated', 'yes')], [header.replace('mmkv=', 'mmkv==')], [header.replace(';', '; ')],
    ['2;' + 'x'.repeat(255)]]) {
    assert.throws(() => resourceMap(shared, headers), /Invalid resource declaration/);
  }
});

test('without the upgrade a requirement fails before project validation', async t => {
  const { HostRun } = await import('../src/host-run.js');
  const run = new HostRun(hello, () => assert.fail('unexpected host command'));
  t.after(() => run.close());
  const reply = await run.execute({ op: 'create', name: 'A', project: '/missing', requireIsolated: ['mmkv', 'asyncStorage'] });
  assert.ok(!reply.ok);
  assert.equal(reply.error.code, 'UNSUPPORTED');
  assert.equal(reply.error.outcome, 'rejected');
  assert.deepEqual(reply.error.resources, { mmkv: 'shared', asyncStorage: 'unknown' });
});

test('an unconfirmed reset never changes requirements and a declined reset can be retried', async () => {
  const { SessionModel } = await import('../src/sessions.js');
  const model = new SessionModel(hello, undefined, resourceMap(hello.sharedResources, [header]));
  const base = { version: 1, hostRunId: hello.hostRunId, sessionId: 's', generation: 1 };
  const create = { ...base, requestId: '1', op: 'create' };
  assert.equal(model.enqueue({ ...create, timeoutMs: 5000, name: 'A', project: '.' }), undefined);
  model.dispatch('1');
  model.receive({ ...create, ok: true });
  const reset = { ...base, requestId: '2', op: 'reset' };
  const command = { ...reset, timeoutMs: 5000 };
  assert.equal(model.enqueue(command, Infinity, ['asyncStorage']), undefined);
  assert.deepEqual(model.dispatch('2'), command);
  assert.equal(model.list()[0]?.requireIsolated, undefined);
  model.receive({ ...reset, ok: false, error: { code: 'HOST_ERROR', reason: 'busy', outcome: 'rejected' } });
  assert.equal(model.list()[0]?.requireIsolated, undefined);
  assert.equal(model.enqueue({ ...command, requestId: '3' }, Infinity, ['asyncStorage']), undefined);
  model.dispatch('3');
  model.receive({ ...reset, requestId: '3', ok: true, nextGeneration: 2 });
  const view = model.list()[0]!;
  assert.deepEqual(view.requireIsolated, ['asyncStorage']);
  view.requireIsolated!.pop();
  assert.deepEqual(model.list()[0]?.requireIsolated, ['asyncStorage']);
});
