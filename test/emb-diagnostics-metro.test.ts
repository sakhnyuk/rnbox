import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import { reply } from '@rnbox/client/embedded';

const createHandlers = createRequire(import.meta.url)('../../src/devtools/embedded-handlers.cjs');

function model(platform: 'android' | 'ios' = 'android', observe = true) {
  const timers = new Map<number, () => void>();
  let clock = 10;
  let exception!: (data: object) => void;
  const hook = { onCommitFiberRoot(..._args: unknown[]) {} };
  const root: any = { current: { child: null } };
  const context: any = {
    __REACT_DEVTOOLS_GLOBAL_HOOK__: hook,
    performance: { now: () => clock },
    setTimeout(fn: () => void, ms: number) { timers.set(ms, fn); return ms; },
    clearTimeout(ms: number) { timers.delete(ms); },
    console: { log() {}, warn() {}, error() {} },
    RN$registerExceptionListener(fn: typeof exception) { exception = fn; },
  };
  const handlers = createHandlers(context, { revision: randomUUID() });
  const api = context.__RNBoxDevTools;
  if (observe) api.observe();
  const runtime = randomUUID();
  const scope = { runtime, connectionId: randomUUID() };
  const configure = () => handlers.configure({ type: 'configure', scope, platform }, () => {});
  configure();
  function call(op: 'owners' | 'react' | 'logs' | 'errors' | 'profile', data: object = {}, failure?: string) {
    const { ref, ...params } = data as { ref?: { tag: number } };
    const dispatch = () => handlers.dispatch({ op, ...params },
      { ...scope, tag: ref?.tag, id: randomUUID(), timeoutMs: 500, signal: new AbortController().signal });
    if (failure) return assert.throws(dispatch, { code: failure });
    const json = JSON.stringify(dispatch());
    assert.doesNotMatch(json, /PRIVATE/);
    return reply[op].parse(JSON.parse(json));
  }
  return {
    root, hook, runtime, timers, call, context, exception, api, handlers,
    commit() { clock++; hook.onCommitFiberRoot(1, root, null, false); },
    reconnect() { scope.connectionId = randomUUID(); configure(); },
    advance(ms: number) { clock += ms; },
  };
}

for (const os of ['ios', 'android'] as const)
  test('Embedded observer on ' + os + ' retains safe render evidence without timing', () => {
    const m = model(os);
    const ref = { tag: 7, runtime: m.runtime, root: randomUUID(), element: randomUUID(), testID: 'title' };
    function render() {
      const props = { token: 'PRIVATE', get read() { return assert.fail('getter'); } };
      m.api.source({ props }, 'src/Editor.tsx', 1, 2);
      const child = { tag: 5, stateNode: { canonical: { nativeTag: 7 } }, type: 'View', memoizedProps: {} };
      m.root.current.child = { tag: 0, type: function Editor() {}, memoizedProps: props, child,
        flags: 1, alternate: m.root.current.child };
      m.commit();
    }
    render();
    assert.equal((m.call('owners', { ref }) as any).owners[0].components[0].name, 'Editor');
    assert.equal((m.call('react', { ref }) as any).commitSeq, 1);
    const profile = (mode: string, failure?: string) => m.call('profile', { mode }, failure);
    profile('start');
    profile('start', 'SESSION_BUSY');
    const setter = m.api.site(() => 20, 'dispatch', 'src/Editor.tsx', 5, 1);
    assert.equal(setter('PRIVATE'), 20);
    render();
    render();
    const p = reply.profile.parse(profile('read'));
    assert.equal(p.timing, false);
    assert.deepEqual(p.top, []);
    assert.deepEqual(p.samples?.map(s => s.seq), [2, 3]);
    assert.equal(p.samples?.[0]?.components?.[0]?.source?.line, 1);
    assert.equal(p.samples?.[0]?.components?.[0]?.id, p.samples?.[1]?.components?.[0]?.id);
    assert.equal(p.dispatches?.[0]?.afterCommitSeq, 1);
    reply.react.parse(m.call('react'));
    for (let i = 0; i < 210; i++) { setter(); render(); }
    const result = reply.profile.parse(profile('stop'));
    assert.equal(result.dropped, 112);
    assert.equal(result.dispatchDropped, 11);
    assert.equal(result.firstSeq, 2);
    assert.equal(result.lastSeq, 213);
    profile('start');
    m.advance(60001);
    profile('read', 'NOT_FOUND');
    profile('start');
    m.handlers.disconnect();
    assert.equal(m.timers.has(60000), false);
    m.reconnect();
    profile('stop', 'NOT_FOUND');
    m.hook.onCommitFiberRoot = () => {};
    assert(m.handlers.ready().unavailable.includes('react'));
  });

test('cursor advances through filtered events, reports eviction and requires a successful refresh', () => {
  const m = model();
  const diag = m.context.__RNBoxDiagnostics;
  const update = { revisionId: '0123456789abcdef', added: [], modified: [{ module: [7] }] };
  m.context.console.warn('token=PRIVATE');
  diag.beginUpdate(); diag.applied(update); diag.beginRefresh();
  m.exception!({ isComponentError: true, message: 'password: PRIVATE' });
  diag.endRefresh(false);
  m.root.current.child = {};
  function refresh(commit: boolean) {
    diag.beginUpdate(); diag.applied(update); diag.beginRefresh();
    if (commit) m.commit();
    diag.endRefresh(true);
  }
  refresh(false);
  const first = reply.errors.parse(m.call('errors'));
  assert.deepEqual(first.events.map(e => e.code), ['CONSOLE_WARNING', 'REACT_ERROR']);
  assert.ok(first.events.every(e => !e.recovered));
  update.modified = [{ module: [9] }];
  refresh(true);
  assert.ok(reply.logs.parse(m.call('logs')).events.every(e => !e.recovered));
  update.modified = [{ module: [7] }];
  refresh(true);
  const next = reply.errors.parse(m.call('errors', { historyId: first.historyId, since: first.nextCursor }));
  assert.equal(next.events[0]?.recovered, true);
  m.call('logs', { historyId: randomUUID() }, 'STALE_CURSOR');
  m.call('errors', { since: 9999 }, 'STALE_CURSOR');
  for (let i = 0; i < 300; i++) m.context.console.log('Authorization: Bearer PRIVATE');
  const burst = reply.logs.parse(m.call('logs'));
  assert.ok(burst.events.some(e => (e.dropped ?? 0) > 1));
  for (let i = 0; i < 300; i++) {
    m.context.console.warn('token=PRIVATE');
    m.call('logs');
  }
  const page = reply.logs.parse(m.call('logs'));
  assert.ok(page.hasMore && page.lost > 0 && page.events.some(e => e.dropped));
});

test('errors without a React observer cannot confirm a recovery', () => {
  const m = model('android', false);
  m.exception!({ message: 'password: PRIVATE' });
  const diag = m.context.__RNBoxDiagnostics;
  diag.beginUpdate(); diag.applied({ revisionId: '0123456789abcdef', added: [], modified: [{ module: [4] }] });
  diag.beginRefresh(); m.commit(); diag.endRefresh(true);
  const page = reply.errors.parse(m.call('errors'));
  assert.deepEqual(page.events.map(row => row.code), ['JS_EXCEPTION']);
  assert.ok(page.events.every(row => !row.recovered));
});

test('wide UTF-8 component rows respect the frame budget and retain window boundaries', () => {
  const m = model();
  const file = '測'.repeat(500) + '.tsx';
  const setter = m.api.site(() => {}, 'dispatch', file, 1, 1);
  m.call('profile', { mode: 'start' });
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
  const p = reply.profile.parse(m.call('profile', { mode: 'stop' }));
  assert.equal(p.firstSeq, 1);
  assert.equal(p.lastSeq, 45);
  assert.equal(p.samples?.at(-1)?.seq, 45);
  assert.ok(p.omitted > 0 && p.dropped > 0);
  assert.equal(p.samples!.length + p.dropped, p.commits);
  assert.equal(p.dispatchDropped, 25);
  assert.ok(Buffer.byteLength(JSON.stringify(p)) < 1024 * 1024 - 4096);
});

test('addressed React rejects unknown, duplicate and protected targets and does not run application getters', () => {
  const m = model();
  const ref = { tag: 7, runtime: m.runtime, root: randomUUID(), element: randomUUID(), testID: 'title' };
  let reads = 0;
  const props = { get hidden() { reads++; return 'PRIVATE'; }, value: 'normal text', secureTextEntry: false };
  const child: any = { tag: 5, stateNode: { canonical: { nativeTag: 7 } }, type: 'View', memoizedProps: props };
  m.call('react', { ref }, 'STALE_REF');
  m.root.current.child = child;
  m.commit();
  const first = reply.react.parse(m.call('react', { ref }));
  assert.equal(first.components[0]?.baseline, true);
  assert.equal(first.components[0]?.source, undefined);
  assert.equal(reads, 0);
  child.sibling = { ...child };
  m.commit();
  m.call('react', { ref }, 'AMBIGUOUS');
  delete child.sibling;
  props.secureTextEntry = true;
  m.commit();
  m.call('react', { ref }, 'UNSUPPORTED');
  assert.equal(reads, 0);
});
