import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { hello, reply } from '@rnbox/client/embedded';
import { analyzeEmbedded, planEmbedded, type Capability } from '../src/embedded-setup/index.js';
import { fixture } from './emb-setup-fixture.js';

type Change = { path: string; before: string | null; after: string };
const load = createRequire(import.meta.url);
const { jsChanges }: { jsChanges(input: unknown): Promise<Change[]> } = load(resolve('src/devtools/embedded.cjs'));
const base = '.rnbox/embedded/';
async function setup(t: TestContext, operations: Capability[], platform: 'android' | 'ios' = 'android') {
  const f = fixture(t);
  const project = realpathSync(f.root);
  const { adapter } = planEmbedded(await analyzeEmbedded({ project }), { platform, operations });
  assert.ok(adapter);
  const installation = { version: 5, platform, projectRoot: project, installationId: randomUUID(), policy: adapter.policy };
  const input = { project, adapter, installation };
  const changes = await jsChanges(input);
  assert.deepEqual(await jsChanges(input), changes);
  for (const c of changes) {
    if (c.before === null) assert.equal(existsSync(join(project, c.path)), false);
    else assert.equal(f.read(c.path), c.before);
    for (const secret of [project, process.cwd(), installation.installationId]) assert.ok(!c.after.includes(secret));
  }
  return { ...f, input, changes };
}

test('JS preparation is read-only and rejects drift, linked or occupied output and mismatched profiles', async t => {
  const { input, changes, file } = await setup(t, ['fill']);
  assert.deepEqual(changes.map(c => c.path).sort(), [base + 'probe.android.js', base + 'probe.js', 'index.js']);
  await assert.rejects(jsChanges({ ...input, adapter: { ...input.adapter, observers: ['xhr'] } }), /INVALID_JS_INPUT/);
  file(base + 'foreign', 'keep');
  await assert.rejects(jsChanges(input), /INVALID_JS_INPUT/);
  const other = await setup(t, ['logs']);
  symlinkSync(input.project, join(other.root, '.rnbox'));
  await assert.rejects(jsChanges(other.input), /INVALID_JS_INPUT/);
  file('index.js', 'changed');
  await assert.rejects(jsChanges(input), /INVALID_JS_INPUT/);
});

async function model(t: TestContext, operations: Capability[], os: 'android' | 'ios' = 'android') {
  const { input, changes, file, read } = await setup(t, operations, os);
  const { project, adapter, installation } = input;
  for (const c of changes) file(c.path, c.after);
  file(adapter.js.transformer, 'exports.transform = args => args; exports.getCacheKey = () => "original";');
  const worker = load(join(project, base, 'worker.cjs'));
  assert.match(worker.getCacheKey({ projectRoot: project }), /^[a-f0-9]{64}$/);
  const transform = (filename: string, src: string, platform = os, dev = true) =>
    worker.transform({ filename, src, options: { projectRoot: project, dev, platform } });
  const env = 'node_modules/react-native/src/setup-env.js';
  assert.equal(transform(env, 'start()', os, false).src, 'start()');
  assert.equal(transform(env, 'start()', os === 'ios' ? 'android' : 'ios').src, 'start()');
  const start = transform(env, 'start();').src;
  const init = transform('node_modules/react-native/Libraries/Core/setUpReactDevTools.js',
    'initialize(hookSettings, shouldStartProfilingNow, initialProfilingSettings);').src;
  class XHR extends EventTarget {
    readyState = 0;
    status = 0;
    open(_method: string, _url: string) { this.readyState = 1; }
    send(_data: string) { this.readyState = 2; }
  }
  const originalSend = XHR.prototype.send;
  let request: ((json: string) => void) | undefined, response: string;
  let exception: ((e: object) => void) | undefined;
  const bridge = {
    ...installation, version: 5, runtime: randomUUID(), port: 1, token: 'token', serverToken: 'server',
    capabilities: ['inspect', 'press', 'fill', 'owners'], ready() {}, reply(json: string) { response = json; },
    async owners(tag: number, id: string) {
      request!(JSON.stringify({ id, op: 'owners', tags: tag ? [tag] : [], timeoutMs: 500 }));
      return response;
    },
    async execute() { return 7; },
  };
  const timers = new Map<number, () => void>();
  let clock = 10;
  const noop = () => {};
  let socket: Socket;
  class Socket {
    static OPEN = 1;
    readyState = 1;
    last = '';
    constructor() { socket = this; }
    onmessage!: (e: { data: string }) => Promise<void>;
    onclose!: () => void;
    send(frame: string) { this.last = frame; }
    close() { this.readyState = 3; this.onclose(); }
    async receive(data: object) {
      await this.onmessage({ data: JSON.stringify(data) });
      assert.doesNotMatch(this.last, /PRIVATE/);
      return JSON.parse(this.last);
    }
  }
  const refresh = transform('node_modules/react-native/Libraries/Core/setUpReactRefresh.js',
    'ReactRefreshRuntime.injectIntoGlobalHook(global); function perform() { ReactRefreshRuntime.performReactRefresh(); }').src;
  const hook = { onCommitFiberRoot(..._args: unknown[]) {} };
  const originalCommit = hook.onCommitFiberRoot;
  const root: any = { current: { child: null } };
  const context = createContext({
    hookSettings: null, shouldStartProfilingNow: false, initialProfilingSettings: null,
    global: {},
    ReactRefreshRuntime: {
      injectIntoGlobalHook() {
        if (hook.onCommitFiberRoot === originalCommit) return;
        const previous = hook.onCommitFiberRoot;
        hook.onCommitFiberRoot = (...args) => previous(...args);
      },
    },
    start() { runInContext(init, context); if (!context.refreshInstalled) runInContext(refresh, context); context.refreshInstalled = true; },
    initialize() { context.__REACT_DEVTOOLS_GLOBAL_HOOK__ = hook; },
    console: { log: noop, warn: noop, error: noop }, performance: { now: () => clock },
    setTimeout(fn: () => void, ms: number) { timers.set(ms, fn); return ms; },
    clearTimeout(ms: number) { timers.delete(ms); },
    RN$registerExceptionListener(fn: typeof exception) { assert.equal(exception, undefined); exception = fn; },
    RN$registerCallableModule(_name: string, factory: () => any) {
      assert.equal(request, undefined);
      request = factory().request;
    },
    XMLHttpRequest: XHR, WebSocket: Socket,
    require() {
      const NativeModules = { RNBoxDevToolsBridge: bridge };
      return { default: NativeModules, NativeModules, Platform: { OS: os } };
    },
  });
  for (let i = 0; i < 2; i++) {
    runInContext(start, context);
    runInContext('(function(){' + read(base + 'probe.' + os + '.js') + '})()', context);
  }
  const has = (op: Capability) => operations.includes(op);
  assert.equal(XHR.prototype.send !== originalSend, has('network'));
  assert.equal(context.console.warn !== noop, has('logs'));
  assert.equal(!!exception, has('errors'));
  assert.equal(!!request, has('owners'));
  assert.equal(hook.onCommitFiberRoot !== originalCommit, has('react') || has('profile') || has('owners'));
  if (has('logs')) {
    const prior = context.console.warn;
    context.console.warn = (...args: unknown[]) => prior(...args);
  }
  const handshake = hello.parse(await socket!.receive({ version: 5, serverToken: 'server' }));
  assert.deepEqual(handshake.capabilities, adapter.policy.capabilities);
  async function call(op: Capability, data: object = {}, failure?: string) {
    const id = randomUUID();
    const r = await socket.receive({ id, timeoutMs: 500, command: { op, ...data } });
    assert.equal(r.id, id);
    if (failure) { assert.equal(r.code, failure); return; }
    assert.equal(r.ok, true, r.code);
    return reply[op].parse(r.result);
  }
  return {
    root, hook, bridge, timers, call, XHR, context, exception, transform, api: context.__RNBoxDevTools,
    commit() { clock++; hook.onCommitFiberRoot(1, root, null, false); },
    raw(op: string) { request!(JSON.stringify({ id: 'x', op, timeoutMs: 500 })); return JSON.parse(response); },
    close() { socket.onclose(); },
    async reconnect() {
      const previous = socket;
      const last = previous.last;
      await previous.onmessage({ data: JSON.stringify({ id: randomUUID(), timeoutMs: 500, command: { op: 'profile', mode: 'start' } }) });
      assert.equal(previous.last, last);
      timers.get(1000)!();
      assert.notEqual(socket, previous);
      hello.parse(await socket.receive({ version: 5, serverToken: 'server' }));
    },
    advance(ms: number) { clock += ms; },
  };
}

test('isolated observers do not enable unrelated APIs or intercept other sources', async t => {
  for (const op of ['network', 'logs', 'errors', 'owners', 'react', 'profile'] as const) {
    const m = await model(t, [op]);
    if (op === 'owners') assert.equal(m.raw('react').code, 'UNSUPPORTED');
    if (op !== 'network') await m.call('network', { mode: 'read' }, 'UNSUPPORTED');
    if (op !== 'profile') await m.call('profile', { mode: 'start' }, 'UNSUPPORTED');
    const options = m.transform('App.tsx', '').plugins?.[0][1];
    assert.equal(!!options?.dispatch, op === 'profile');
    assert.equal(!!options?.fetch, op === 'network');
    assert.equal(!!options?.jsx, ['react', 'profile', 'owners'].includes(op));
  }
});

for (const os of ['ios', 'android'] as const)
  test('scoped worker through probe on ' + os + ' retains safe render evidence without timing', async t => {
    const m = await model(t, ['owners', 'react', 'network', 'logs', 'errors', 'profile'], os);
    const ref = { tag: 7, runtime: m.bridge.runtime, root: randomUUID(), element: randomUUID(), testID: 'title' };
    function render() {
      const props = { token: 'PRIVATE', get read() { return assert.fail('getter'); } };
      m.api.source({ props }, 'src/Editor.tsx', 1, 2);
      const child = { tag: 5, stateNode: { canonical: { nativeTag: 7 } }, type: 'View', memoizedProps: {} };
      m.root.current.child = { tag: 0, type: function Editor() {}, memoizedProps: props, child,
        flags: 1, alternate: m.root.current.child };
      m.commit();
    }
    render();
    assert.equal((await m.call('owners', { ref }) as any).owners[0].components[0].name, 'Editor');
    assert.equal((await m.call('react', { ref }) as any).commitSeq, 1);
    const profile = (mode: string, failure?: string) => m.call('profile', { mode }, failure);
    await profile('start');
    await profile('start', 'SESSION_BUSY');
    const setter = m.api.site(() => 20, 'dispatch', 'src/Editor.tsx', 5, 1);
    assert.equal(setter('PRIVATE'), 20);
    render();
    render();
    const p = reply.profile.parse(await profile('read'));
    assert.equal(p.timing, false);
    assert.deepEqual(p.top, []);
    assert.deepEqual(p.samples?.map(s => s.seq), [2, 3]);
    assert.equal(p.samples?.[0]?.components?.[0]?.source?.line, 1);
    assert.equal(p.samples?.[0]?.components?.[0]?.id, p.samples?.[1]?.components?.[0]?.id);
    assert.equal(p.dispatches?.[0]?.afterCommitSeq, 1);
    reply.react.parse(await m.call('react'));
    for (let i = 0; i < 210; i++) { setter(); render(); }
    const result = reply.profile.parse(await profile('stop'));
    assert.equal(result.dropped, 112);
    assert.equal(result.dispatchDropped, 11);
    assert.equal(result.firstSeq, 2);
    assert.equal(result.lastSeq, 213);
    await profile('start');
    m.advance(60001);
    await profile('read', 'NOT_FOUND');
    await profile('start');
    m.close();
    assert.equal(m.timers.has(60000), false);
    await m.reconnect();
    await profile('stop', 'NOT_FOUND');
    m.hook.onCommitFiberRoot = () => {};
    assert.equal(m.context.__RNBoxEmbeddedHandlers.ready('react'), false);
  });

test('XHR works without React, observes failure and clear without exposing request fields', async t => {
  const m = await model(t, ['network']);
  const xhr = new m.XHR();
  xhr.open('POST', 'https://PRIVATE');
  xhr.send('PRIVATE');
  xhr.dispatchEvent(new Event('timeout'));
  xhr.dispatchEvent(new Event('loadend'));
  const data = reply.network.parse(await m.call('network', { mode: 'read' }));
  assert.equal(data.requests[0]?.state, 'timeout');
  assert.equal(data.requests[0]?.actionId, undefined);
  assert.equal(reply.network.parse(await m.call('network', { mode: 'clear' })).requests.length, 0);
  m.XHR.prototype.send = () => {};
  assert.equal(m.context.__RNBoxEmbeddedHandlers.ready('network'), false);
});

test('cursor advances through filtered events, reports eviction and requires a successful refresh', async t => {
  const m = await model(t, ['logs', 'errors', 'owners']);
  const diag = m.context.__RNBoxDiagnostics;
  const update = { revisionId: '0123456789abcdef', added: [], modified: [{ module: [7] }] };
  m.context.console.warn('PRIVATE');
  diag.beginUpdate(); diag.applied(update); diag.beginRefresh();
  m.exception!({ isComponentError: true, message: 'PRIVATE' });
  diag.endRefresh(false);
  m.root.current.child = {};
  function refresh(commit: boolean) {
    diag.beginUpdate(); diag.applied(update); diag.beginRefresh();
    if (commit) m.commit();
    diag.endRefresh(true);
  }
  refresh(false);
  const first = reply.errors.parse(await m.call('errors'));
  assert.deepEqual(first.events.map(e => e.code), ['CONSOLE_WARNING', 'REACT_ERROR']);
  assert.ok(first.events.every(e => !e.recovered));
  update.modified = [{ module: [9] }];
  refresh(true);
  assert.ok(reply.logs.parse(await m.call('logs')).events.every(e => !e.recovered));
  update.modified = [{ module: [7] }];
  refresh(true);
  const next = reply.errors.parse(await m.call('errors', { historyId: first.historyId, since: first.nextCursor }));
  assert.equal(next.events[0]?.recovered, true);
  await m.call('logs', { historyId: randomUUID() }, 'STALE_CURSOR');
  await m.call('errors', { since: 9999 }, 'STALE_CURSOR');
  for (let i = 0; i < 300; i++) m.context.console.log('PRIVATE');
  const burst = reply.logs.parse(await m.call('logs'));
  assert.ok(burst.events.some(e => (e.dropped ?? 0) > 1));
  for (let i = 0; i < 300; i++) {
    m.context.console.warn('PRIVATE');
    m.context.__RNBoxEmbeddedHandlers.dispatch({ op: 'logs' }, {});
  }
  const page = reply.logs.parse(await m.call('logs'));
  assert.ok(page.hasMore && page.lost > 0 && page.events.some(e => e.dropped));
});

test('errors alone never installs a React observer or confirms an unrelated recovery', async t => {
  const m = await model(t, ['errors']);
  m.exception!({ message: 'PRIVATE' });
  const diag = m.context.__RNBoxDiagnostics;
  diag.beginUpdate(); diag.applied({ revisionId: '0123456789abcdef', added: [], modified: [{ module: [4] }] });
  diag.beginRefresh(); m.commit(); diag.endRefresh(true);
  const page = reply.errors.parse(await m.call('errors'));
  assert.deepEqual(page.events.map(row => row.code), ['JS_EXCEPTION']);
  assert.ok(page.events.every(row => !row.recovered));
});

test('wide UTF-8 component rows respect the frame budget and retain window boundaries', async t => {
  const m = await model(t, ['profile']);
  const file = '測'.repeat(500) + '.tsx';
  const setter = m.api.site(() => {}, 'dispatch', file, 1, 1);
  await m.call('profile', { mode: 'start' });
  for (let i = 0; i < 45; i++) {
    let child = null;
    for (let j = 0; j < 40; j++) {
      const props = { text: 'PRIVATE' };
      m.api.source({ props }, file, j + 1, 1);
      child = { tag: 0, type: function Content() {}, memoizedProps: props, child };
    }
    m.root.current.child = child;
    m.commit();
    for (let j = 0; j < 5; j++) setter('PRIVATE');
  }
  const p = reply.profile.parse(await m.call('profile', { mode: 'stop' }));
  assert.equal(p.firstSeq, 1);
  assert.equal(p.lastSeq, 45);
  assert.equal(p.samples?.at(-1)?.seq, 45);
  assert.ok(p.omitted > 0 && p.dropped > 0);
  assert.equal(p.samples!.length + p.dropped, p.commits);
  assert.equal(p.dispatchDropped, 25);
  assert.ok(Buffer.byteLength(JSON.stringify(p)) < 1024 * 1024 - 4096);
});

test('addressed React rejects unknown, duplicate and protected targets and does not run application getters', async t => {
  const m = await model(t, ['react']);
  const ref = { tag: 7, runtime: m.bridge.runtime, root: randomUUID(), element: randomUUID(), testID: 'title' };
  let reads = 0;
  const props = { get hidden() { reads++; return 'PRIVATE'; }, value: 'PRIVATE', secureTextEntry: false };
  const child: any = { tag: 5, stateNode: { canonical: { nativeTag: 7 } }, type: 'View', memoizedProps: props };
  await m.call('react', { ref }, 'STALE_REF');
  m.root.current.child = child;
  m.commit();
  const first = reply.react.parse(await m.call('react', { ref }));
  assert.equal(first.components[0]?.baseline, true);
  assert.equal(first.components[0]?.source, undefined);
  assert.equal(reads, 0);
  child.sibling = { ...child };
  m.commit();
  await m.call('react', { ref }, 'AMBIGUOUS');
  delete child.sibling;
  props.secureTextEntry = true;
  m.commit();
  await m.call('react', { ref }, 'UNSUPPORTED');
  assert.equal(reads, 0);
});
