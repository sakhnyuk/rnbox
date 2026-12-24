import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { probeReady } from '@rnbox/client/session';
import { reply } from '@rnbox/client/embedded';
import { host } from './devtools-fixture.js';

const load = createRequire(resolve('metro.cjs'));
const create = load('./src/devtools/embedded-handlers.cjs');
function fixture(platform: 'ios' | 'android', network?: Function) {
  const event = { type: 'configure', platform, scope: { runtime: randomUUID(), connectionId: randomUUID() } };
  let exception!: Function;
  const hook = { onCommitFiberRoot(..._args: unknown[]) {} };
  const global: any = {
    performance, setTimeout, clearTimeout, console: { log() {}, warn() {}, error() {} },
    __REACT_DEVTOOLS_GLOBAL_HOOK__: hook,
    RN$registerExceptionListener(callback: Function) { exception = callback; },
  };
  const revision = randomUUID();
  const handlers = create(global, { revision }, network ?? null);
  handlers.installNetwork();
  const api = global.__RNBoxDevTools;
  api.observe();
  const props = { title: 'Shipping', author: 'Ada', shipping: 'air', spinner: false, isPinned: true, count: 1, password: 'secret', session: true };
  const view = host(17, props);
  api.source({ props }, 'src/Edit.tsx', 11, 7);
  const root = { current: { tag: 3, child: view, mode: 2, actualDuration: 1 } };
  const commit = () => hook.onCommitFiberRoot(1, root, 0, false);
  commit();
  exception({ message: 'startup' });
  let changes = 0;
  const start = () => handlers.configure(event, () => changes++);
  start();
  const ready = () => probeReady.parse({ type: 'ready', scope: event.scope, ...handlers.ready() });
  function send(command: { op: keyof typeof reply; mode?: string; since?: number; historyId?: string }, tag?: number) {
    const id = randomUUID(), { scope } = event;
    const context = { ...scope, id, tag, timeoutMs: 1000, signal: new AbortController().signal };
    const result = handlers.dispatch(command, context);
    const json = JSON.stringify({ type: 'reply', phase: 'dispatch', scope, id, ok: true, result });
    assert.doesNotMatch(json, /private-value|secret|"name":"(?:password|session)"|canary/);
    assert.deepEqual(reply[command.op].parse(JSON.parse(json).result), JSON.parse(json).result);
    return result;
  }
  return { send, start, ready, handlers, api, revision, event, props, hook, commit, global, exception, changes: () => changes };
}

for (const platform of ['ios', 'android'] as const) {
  test(platform + ' dispatches every advertised observer and isolates reconnects', () => {
    const f = fixture(platform);
    const ready = f.ready();
    assert.deepEqual(ready.capabilities, ['owners', 'react', 'profile', 'logs', 'errors']);
    assert.deepEqual(ready.missing, ['network']);
    assert.equal(ready.bundleRevision, f.revision);
    assert.equal(f.send({ op: 'owners' }, 17).owners[0].components[0].source.line, 11);
    const read = () => f.send({ op: 'react' }, 17).components[0];
    const first = read();
    assert.equal(first.baseline, true);
    assert.deepEqual(Object.fromEntries(first.props.map((f: any) => [f.name, f.value])),
      { title: 'Shipping', author: 'Ada', shipping: 'air', spinner: 'false', isPinned: 'true', count: '1' });
    f.props.count++;
    assert.equal(read().changes[0].after, '2');
    Object.assign(f.props, { secureTextEntry: true });
    assert.throws(read, { code: 'UNSUPPORTED' });
    const initial = f.send({ op: 'logs' });
    assert.equal(initial.events.at(-1).message, 'startup');
    f.global.console.log('Shipping', 9);
    f.exception({ message: 'token=canary' });
    const page = f.send({ op: 'logs', since: initial.nextCursor });
    assert.deepEqual(page.events.map((e: any) => e.code), ['CONSOLE_LOG', 'JS_EXCEPTION']);
    assert.deepEqual(page.events.map((e: any) => e.message), ['Shipping 9', '[redacted]']);
    assert.equal(f.send({ op: 'errors', since: page.nextCursor - 1 }).events[0].seq, page.nextCursor);
    assert.throws(() => f.send({ op: 'logs', since: 10 }), { code: 'STALE_CURSOR' });
    assert.equal(f.send({ op: 'profile', mode: 'start' }).active, true);
    f.api.site(() => {}, 'dispatch', 'src/App.tsx', 12, 5)();
    f.commit();
    assert.equal(f.send({ op: 'profile', mode: 'read' }).dispatches.length, 1);
    assert.equal(f.send({ op: 'profile', mode: 'stop' }).commits, 1);
    f.send({ op: 'profile', mode: 'start' });
    const old = { ...f.event.scope };
    f.event.scope = { ...old, connectionId: randomUUID() };
    f.start();
    assert.throws(() => f.send({ op: 'logs', historyId: page.historyId }), { code: 'STALE_CURSOR' });
    assert.throws(() => f.send({ op: 'profile', mode: 'read' }), { code: 'NOT_FOUND' });
    assert.throws(() => f.handlers.dispatch({ op: 'react' }, old), { code: 'STALE_TARGET' });
    assert.throws(() => f.handlers.dispatch({ op: 'react' }, { ...f.event.scope, signal: { aborted: true } }),
      { code: 'CANCELLED' });
    assert.equal(f.send({ op: 'logs' }).nextCursor, page.nextCursor);
    f.hook.onCommitFiberRoot = () => {};
    assert.deepEqual(f.ready().unavailable, ['owners', 'react', 'profile']);
    assert.throws(() => f.send({ op: 'react' }), { code: 'UNAVAILABLE' });
    f.handlers.disconnect();
    assert.throws(() => f.send({ op: 'logs' }), { code: 'STALE_TARGET' });
  });
}

test('network factory is scoped and invalidates retained rows before changed readiness', () => {
  const calls: string[] = [];
  let notify!: Function;
  const f = fixture('ios', ({ locations }: any) => {
    return {
      install() { calls.push('install'); },
      configure(_: unknown, notifyChange: Function) { notify = notifyChange; },
      ready: () => ({ networkSources: { fetch: 'ready', xhr: 'missing' } }),
      dispatch: () => ({ generation: 1, source: 'fetch', pendingRequests: 0, dropped: 0, requests: [] }),
      invalidateMap() { assert.equal(locations.revision(), undefined); calls.push('invalidate'); },
      disconnect() { calls.push('disconnect'); },
    };
  });
  assert.equal(f.send({ op: 'network', mode: 'read' }).source, 'fetch');
  f.api.invalidateMap();
  assert.equal(f.ready().bundleRevision, undefined);
  assert.equal(f.changes(), 1);
  f.handlers.disconnect();
  notify();
  assert.equal(f.changes(), 1);
  assert.deepEqual(calls, ['install', 'invalidate', 'disconnect']);
});

test('a network factory receives only the transport callback of its own configuration', async () => {
  type Transport = (frame: unknown) => Promise<void>;
  const transports: (Transport | undefined)[] = [];
  const f = fixture('ios', () => {
    return { install() {}, configure(_: unknown, __: Function, transport: Transport) { transports.push(transport); }, disconnect() {} };
  });
  assert.equal(transports[0], undefined);
  const received: unknown[] = [];
  const transport = async (frame: unknown) => { received.push(frame); };
  f.event.scope = { ...f.event.scope, connectionId: randomUUID() };
  f.handlers.configure(f.event, () => {}, transport);
  assert.equal(transports[1], transport);
  const frame = { type: 'open', scope: f.event.scope, data: {
    traceId: randomUUID(), attempt: 1, remainingMs: 5000,
  } };
  await transports[1](frame);
  assert.deepEqual(received, [frame]);
  f.event.scope = { ...f.event.scope, connectionId: randomUUID() };
  f.start();
  assert.equal(transports[2], undefined);
  f.handlers.disconnect();
});

test('a component name or test ID alone cannot turn a button into a protected input', () => {
  const f = fixture('ios');
  for (const testID of ['auth-submit', 'session-refresh', 'resetPasswordButton', 'auth-email']) {
    Object.assign(f.props, { testID, name: testID, value: 'editor@example.com' });
    const first = f.send({ op: 'react' }, 17).components[0];
    assert.equal(first.props.find((p: any) => p.name === 'value').value, 'editor@example.com');
    assert.equal(f.send({ op: 'owners' }, 17).owners[0].tag, 17);
  }
  for (const autoComplete of ['password', 'new-password', 'one-time-code', 'cc-number', 'sms-otp']) {
    Object.assign(f.props, { autoComplete });
    assert.throws(() => f.send({ op: 'react' }, 17), { code: 'UNSUPPORTED' });
  }
});
