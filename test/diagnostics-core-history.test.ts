import assert from 'node:assert/strict';
import { test } from 'node:test';
import { History } from '../src/diagnostics/history.js';
import { failure } from '../src/sessions.js';
import type { DiagnosticCommand } from '../src/commands.js';
import type { Hello, Request } from '../src/protocol.js';
import type { MetroDiagnosticsLease } from '../src/diagnostics-protocol.js';

const hello: Hello = { version: 1, hostRunId: 'one', capabilities: ['create', 'reset', 'diagnostics'], sharedResources: [] };
const address = { version: 1 as const, hostRunId: 'one', sessionId: 'a', generation: 1, requestId: 'first' };
const create: Request = { ...address, op: 'create', timeoutMs: 1000, name: 'A', project: 'dir' };
const render = { source: 'react', code: 'REACT_ERROR', stage: 'render' };
const commit = { source: 'react', code: 'REACT_COMMIT', stage: 'render', commitSeq: 1 };
const applied = { source: 'hmr', code: 'HMR_APPLIED', stage: 'hmr', revisionId: 'ab' };
const info = { source: 'console', code: 'CONSOLE_LOG', stage: 'runtime' };

function scenario(host = hello, lease: MetroDiagnosticsLease = { workerId: 'worker' }) {
  const history = new History();
  const query = (command: DiagnosticCommand, signal = new AbortController().signal) => history.query(command, signal);
  const send = (diagnostic: object, envelope = address) =>
    history.signal(host, { ...envelope, diagnostic }, () => lease);
  history.begin(host, create);
  history.sent(create, lease);
  const confirm = () => history.finish(create, { ...address, op: 'create', ok: true });
  const health = async () => {
    const result = await query({ op: 'health', target: 'A' });
    assert.ok(result.ok && 'status' in result);
    return result;
  };
  return { query, history, send, confirm, health };
}

test('early failures, rejected reset, recycled generation and independent recovery evidence', async () => {
  const { query, history, send, confirm, health } = scenario();
  send(render);
  assert.equal((await health()).status, 'unknown');
  confirm();
  send(commit);
  assert.equal((await health()).status, 'unhealthy');
  send(applied);
  send({ ...commit, commitSeq: 2, revisionId: 'cd' });
  assert.equal((await health()).status, 'unhealthy');
  const waiting = query({ op: 'wait', healthy: true, target: 'A', timeoutMs: 200 });
  send({ ...applied, revisionId: 'ef' });
  send({ ...commit, commitSeq: 3, revisionId: 'ef' });
  assert.ok((await waiting).ok);
  assert.equal((await health()).active.length, 0);
  const reset: Request = { ...address, op: 'reset', requestId: 'bad', timeoutMs: 1000 };
  history.begin(hello, reset);
  history.sent(reset);
  const next = { ...address, requestId: 'bad', generation: 2 };
  send({ source: 'native', stage: 'runtime', code: 'NATIVE_FATAL' }, next);
  history.finish(reset, failure(reset, 'HOST_ERROR', 'private details'));
  assert.equal((await health()).status, 'healthy');
  const report = await query({ op: 'diagnose', target: 'A' });
  assert.ok(report.ok && 'attempts' in report && report.attempts[0]?.events[0]?.code === 'NATIVE_FATAL');
  assert.ok(!JSON.stringify(report).includes('private details'));
  const retry = { ...reset, requestId: 'good' };
  history.begin(hello, retry);
  history.sent(retry);
  send(render, next);
  send(commit, { ...next, requestId: 'good' });
  history.finish(retry, { ...address, requestId: 'good', op: 'reset', ok: true, nextGeneration: 2 });
  send(render);
  assert.equal((await health()).status, 'healthy');
  assert.equal((await health()).address.generation, 2);
  const old = await query({ op: 'health', target: address });
  assert.ok(old.ok && 'phase' in old && old.phase === 'retired');
});

test('bounded history and loss reporting do not clear active failures', async () => {
  const { query, history, send, confirm, health } = scenario();
  confirm();
  send({ ...render, fatal: true });
  send(applied);
  send({ ...commit, revisionId: 'ab' });
  history.metro(hello, { workerId: 'other', event: { source: 'metro', stage: 'bundle', code: 'METRO_EXIT' } });
  history.metro(hello, { workerId: 'worker', event: { source: 'metro', stage: 'bundle', code: 'METRO_BUILD' } });
  const first = await query({ op: 'errors', target: 'A' });
  assert.ok(first.ok && 'events' in first);
  assert.deepEqual(first.shared.map(e => e.code), ['METRO_BUILD']);
  assert.match(first.events.find(e => e.code === 'REACT_ERROR')!.hint, /reset/);
  for (let i = 0; i < 600; i++) send(info);
  const page = await query({ op: 'logs', target: 'A', since: first.nextCursor });
  assert.ok(page.ok && 'events' in page && page.hasMore && page.lost === 88);
  assert.equal(page.events.length, 64);
  assert.equal((await health()).status, 'unhealthy');
  const more = await query({ op: 'logs', target: 'A', since: page.nextCursor });
  assert.ok(more.ok && 'events' in more && more.events[0]?.seq === page.nextCursor + 1 && !more.lost);
  const controller = new AbortController();
  const wait = query({ op: 'wait', target: 'A', healthy: true }, controller.signal);
  controller.abort();
  assert.equal((await wait).ok, false);
  const errors = await query({ op: 'errors', target: 'A', since: page.nextCursor });
  assert.ok(errors.ok && 'events' in errors && !errors.events.length);
  const follow = query({ op: 'logs', target: 'A', follow: true, since: errors.nextCursor });
  history.disconnect(hello);
  const result = await follow;
  assert.ok(result.ok && 'shared' in result && result.shared[0]?.code === 'HOST_DISCONNECTED');
  assert.equal((await health()).status, 'unknown');
});

test('symbolication enriches only the original event, old hosts and invalid signals cannot claim health', async () => {
  const legacy = scenario({ ...hello, capabilities: ['create'] });
  legacy.confirm();
  legacy.send(commit);
  assert.equal((await legacy.health()).coverage, 'unsupported');
  const { send, confirm, health, query } = scenario(hello, {
    workerId: 'worker', symbolicate: async () => [{ file: 'App.tsx', line: 12 }],
  });
  confirm();
  send({ ...commit, extra: true });
  assert.equal((await health()).status, 'unknown');
  send({ ...render, bundleId: '0123456789abcdef', frames: [{ line: 100, column: 1 }] });
  send({ ...info, reason: 'secret' });
  send(applied);
  send({ ...commit, revisionId: 'ab' });
  await new Promise(resolve => setImmediate(resolve));
  const result = await query({ op: 'logs', target: 'A' });
  assert.ok(result.ok && 'events' in result);
  assert.deepEqual(result.events.map(e => e.seq), [1, 2, 3]);
  assert.equal(result.events[0]?.frames?.[0]?.line, 12);
  assert.equal((await health()).status, 'healthy');
});

test('log-only throttling preserves health but generic loss on a log makes it unknown', async () => {
  const { send, confirm, health, query } = scenario();
  confirm();
  send(commit);
  send({ ...info, logDropped: 4 });
  send({ ...render, logDropped: 2 });
  assert.equal((await health()).status, 'healthy');
  send({ ...info, logDropped: 2, dropped: 1 });
  const result = await query({ op: 'logs', target: 'A' });
  assert.ok(result.ok && 'events' in result);
  assert.equal(result.events.at(-1)?.logDropped, 2);
  assert.equal(result.events.at(-1)?.dropped, 1);
  assert.equal((await health()).status, 'unknown');
});

test('shared failures have independent lifetimes, acknowledgements of other workers do not clear them', async () => {
  const { history, send, confirm, health } = scenario();
  send(commit);
  confirm();
  const emit = (workerId: string, code: 'METRO_BUILD_OK' | 'METRO_BUILD') =>
    history.metro(hello, { workerId, event: { code, stage: 'bundle', source: 'metro' } });
  emit('worker', 'METRO_BUILD');
  emit('other', 'METRO_BUILD_OK');
  for (let i = 0; i < 520; i++) send(info);
  const report = await health();
  assert.equal(report.active.length, 0);
  assert.equal(report.status, 'unknown');
  emit('worker', 'METRO_BUILD_OK');
  send(render);
  emit('worker', 'METRO_BUILD_OK');
  assert.equal((await health()).status, 'unhealthy');
});

test('disconnect after failed reset resolves the last confirmed session and probes only its exact device', async () => {
  const { history, health, send, confirm } = scenario();
  send(commit);
  confirm();
  const reset: Request = { ...address, op: 'reset', requestId: 'bad', timeoutMs: 1000 };
  history.begin(hello, reset);
  history.sent(reset);
  history.finish(reset, failure(reset, 'HOST_ERROR', 'private details'));
  const seen: string[] = [];
  history.disconnect(hello, 'emulator-5554', async value => {
    seen.push(value);
    return { name: 'device', ok: false, reason: 'offline', issue: { code: 'DEVICE_OFFLINE',
      stage: 'device', reason: 'offline', platform: 'android', source: 'android', retryable: true, hint: 'connect' } };
  });
  await new Promise(resolve => setImmediate(resolve));
  const result = await health();
  assert.equal(result.phase, 'disconnected');
  assert.equal(result.device, 'unavailable');
  assert.equal(result.runtimeId, address.requestId);
  assert.deepEqual(seen, ['emulator-5554']);
});

test('a successful refresh proves local recovery only for failures preceding this runtime update', async () => {
  const { history, health, send, confirm } = scenario();
  confirm();
  send(commit);
  const b = { ...address, sessionId: 'b', requestId: 'second' };
  const createB: Request = { ...create, ...b, op: 'create', name: 'B', project: 'dir' };
  history.begin(hello, createB);
  history.sent(createB, { workerId: 'worker' });
  history.finish(createB, { ...b, op: 'create', ok: true });
  send(commit, b);
  const fail = () => history.metro(hello, { workerId: 'worker',
    event: { code: 'BABEL_TRANSFORM', source: 'babel', stage: 'transform' } });
  fail();
  send(applied);
  send({ ...commit, revisionId: 'ab', commitSeq: 2 });
  assert.equal((await health()).status, 'healthy');
  assert.deepEqual((await health()).sharedActive, []);
  const stateB = await history.query({ op: 'health', target: 'B' }, new AbortController().signal);
  assert.ok(stateB.ok && 'status' in stateB && stateB.status === 'unknown' && !stateB.active.length && stateB.sharedActive.length === 1);
  send({ ...applied, revisionId: 'cd' });
  fail();
  send({ ...commit, revisionId: 'cd', commitSeq: 3 });
  assert.equal((await health()).status, 'unknown');
  history.metro(hello, { workerId: 'worker', event: { source: 'metro', stage: 'bundle', code: 'METRO_EXIT' } });
  send({ ...applied, revisionId: 'ef' });
  send({ ...commit, revisionId: 'ef', commitSeq: 4 });
  const afterExit = await health();
  assert.equal(afterExit.status, 'unknown');
  assert.ok(afterExit.sharedActive.some(event => event.code === 'METRO_EXIT'));
});

test('a failed reset keeps late source coordinates on the original attempt only', async () => {
  const { history, send, confirm, query, health } = scenario(hello, {
    workerId: 'worker', symbolicate: async () => [{ file: 'Inbox.tsx', line: 8 }],
  });
  confirm();
  send(commit);
  const reset: Request = { ...address, op: 'reset', requestId: 'failed', timeoutMs: 1000 };
  history.begin(hello, reset);
  history.sent(reset);
  send({ ...render, bundleId: '0123456789abcdef', frames: [{ line: 100, column: 1 }] },
    { ...address, generation: 2, requestId: reset.requestId });
  history.finish(reset, failure(reset, 'HOST_ERROR', 'failed'));
  await new Promise(resolve => setImmediate(resolve));
  const report = await query({ op: 'diagnose', target: 'A' });
  assert.ok(report.ok && 'attempts' in report);
  assert.equal(report.attempts[0]?.events[0]?.frames?.[0]?.line, 8);
  assert.equal((await health()).status, 'healthy');
});
