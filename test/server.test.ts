import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { listenHost } from '../src/transport.js';
import { Client } from '../src/client.js';
import type { Result, Status } from '../src/commands.js';
import { hostCommandSchema, type HostCommand } from '../src/protocol.js';
import { socketPath } from '../src/socket.js';
import { project, temp } from './fixture.js';

async function until(check: () => boolean | Promise<boolean>) {
  const end = Date.now() + 5000;
  while (!await check()) {
    assert.ok(Date.now() < end, 'Condition timed out');
    await wait(10);
  }
}

function gone(pid: number) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

async function server(t: TestContext) {
  const home = join(temp(t), 'long-path-🌐'.repeat(12));
  const path = socketPath(home);
  assert.ok(Buffer.byteLength(path) < 104);
  const client = new Client(home);
  const started = await client.start();
  const url = new URL(started.connectUrl);
  const address = 'ws://127.0.0.1:' + url.searchParams.get('port') + '/host';
  const authorization = 'Bearer ' + url.searchParams.get('token');
  t.after(async () => {
    if (existsSync(path)) await client.request({ op: 'stop' });
    await until(() => gone(started.pid));
    rmdirSync(dirname(path));
  });
  function open(auth = authorization, declarations?: string | string[]) {
    return new WebSocket(address, { headers: { authorization: auth,
      ...(declarations && { 'X-RNBox-Resources': declarations }) } });
  }
  async function list(): Promise<Status> {
    const result = await client.request({ op: 'list' });
    assert.ok(result.ok && result.op === 'list');
    return result;
  }
  async function connect(hostRunId: string, extra: string[] = []) {
    const ws = open();
    await once(ws, 'open');
    ws.send(JSON.stringify({
      version: 1, hostRunId, capabilities: ['create', 'inspect', 'reset', 'destroy', 'show', 'hide', ...extra],
      sharedResources: ['network'],
    }));
    await until(async () => (await list()).host?.hostRunId === hostRunId);
    return ws;
  }
  return { client, home, path, open, list, connect, started };
}

function answer(ws: WebSocket, frame: HostCommand) {
  const { version, hostRunId, requestId, sessionId, generation, op } = frame.request;
  const result = { version, hostRunId, requestId, sessionId, generation, op, ok: true };
  const extra = op === 'inspect' ? { tree: {
    source: 'native', revision: 1, nodes: [{ elementId: '1', role: 'text', text: sessionId, visibility: 'hidden' }],
  } } : op === 'reset' ? { nextGeneration: generation + 1 } : {};
  ws.send(JSON.stringify({ ...result, ...extra }));
}

test('authenticated host, independent CLI processes, window, stale address and middle removal', async t => {
  const { client, home, path, open, list, connect, started } = await server(t);
  assert.equal((await list()).host, null);
  await assert.rejects(client.start(), /EADDRINUSE/);
  assert.equal((await list()).pid, started.pid);
  await assert.rejects(once(open('wrong'), 'open'), /403/);
  const bad = open();
  await once(bad, 'open');
  bad.send('{}');
  await once(bad, 'close');
  const ws = await connect('one');
  await assert.rejects(once(open('invalid'), 'open'), /403/);
  assert.equal((await list()).host?.hostRunId, 'one');
  const sent: HostCommand[] = [];
  ws.on('message', data => {
    const frame = hostCommandSchema.parse(JSON.parse(data.toString()));
    sent.push(frame);
    answer(ws, frame);
  });
  const run = async (cwd: string, ...args: string[]): Promise<Result> => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      join(import.meta.dirname, '../../bin/rnbox'), ...args, '--json',
    ], { cwd, env: { ...process.env, RNBOX_HOME: home, RNBOX_NO_UPDATE_CHECK: '1' } });
    return JSON.parse(stdout);
  };
  for (const name of ['left', 'middle', 'right']) {
    assert.ok((await run(project(t), 'session', 'create', name)).ok);
  }
  const info = await run(dirname(home), 'session', 'list');
  assert.ok(info.ok && info.op === 'list');
  assert.equal(new Set(info.sessions.map(s => s.bundleUrl)).size, 3);
  const [left, middle, right] = info.sessions;
  assert.ok(left && middle && right);
  assert.ok((await client.request({ op: 'show', target: 'middle' })).ok);
  const busy = await client.request({ op: 'show', target: 'right' });
  assert.ok(!busy.ok && 'error' in busy && busy.error.code === 'WINDOW_BUSY');
  assert.ok((await client.request({ op: 'reset', target: 'middle' })).ok);
  assert.equal((await list()).sessions[1]?.shown, true);
  const count = sent.length;
  const stale = await client.request({ op: 'destroy', target: {
    sessionId: middle.sessionId, hostRunId: middle.hostRunId, generation: 1,
  } });
  assert.ok(!stale.ok && 'error' in stale && stale.error.code === 'STALE_SESSION');
  assert.equal(sent.length, count);
  await run(dirname(home), 'hide', 'middle');
  await run(dirname(home), 'session', 'destroy', 'middle');
  assert.deepEqual((await list()).sessions, [left, right]);
  assert.ok(gone(middle.metroPid));
  for (const session of [left, right]) {
    const reply = await run(dirname(home), 'inspect', session.name);
    assert.ok(reply.ok && reply.op === 'inspect');
    assert.equal(reply.tree.nodes[0]?.text, session.sessionId);
  }
  await run(dirname(home), 'stop');
  assert.ok(!existsSync(path));
  assert.ok(gone(left.metroPid) && gone(right.metroPid));
});

test('disconnect during Metro startup or create retires only the old run, stop resolves inspect', async t => {
  const { client, connect, list } = await server(t);
  let ws = await connect('initial');
  for (const mode of ['normal', 'late']) {
    const root = project(t, mode);
    const frame = mode === 'normal' ? once(ws, 'message') : undefined;
    const pending = client.request({ op: 'create', project: root, name: 'A' });
    await until(() => existsSync(join(root, 'pid')));
    const pid = Number(readFileSync(join(root, 'pid'), 'utf8'));
    if (frame) await frame;
    ws.terminate();
    await until(async () => !(await list()).host);
    ws = await connect('after-' + mode);
    if (mode === 'late') {
      ws.once('message', data => answer(ws, hostCommandSchema.parse(JSON.parse(data.toString()))));
      assert.ok((await client.request({ op: 'create', project: project(t), name: 'A' })).ok);
      assert.ok(!gone(pid), 'old worker should still be retiring');
      writeFileSync(join(root, 'resume'), '');
    }
    const reply = await pending;
    assert.ok(!reply.ok && 'error' in reply && reply.error.code === 'HOST_ERROR');
    assert.equal(reply.error.outcome, mode === 'late' ? 'rejected' : 'unknown');
    assert.ok(gone(pid));
  }
  const [session] = (await list()).sessions;
  assert.equal(session?.hostRunId, 'after-late');
  assert.ok(session.metroAlive);
  const inspect = once(ws, 'message');
  const pending = client.request({ op: 'inspect', target: 'A' });
  await inspect;
  assert.ok((await client.request({ op: 'stop' })).ok);
  const reply = await pending;
  assert.ok(!reply.ok && 'error' in reply && reply.error.outcome === 'unknown');
});

test('SIGTERM closes only the addressed daemon, worker and socket', async t => {
  const one = await server(t);
  const two = await server(t);
  const ws = await one.connect('run');
  ws.once('message', data => answer(ws, hostCommandSchema.parse(JSON.parse(data.toString()))));
  assert.ok((await one.client.request({ op: 'create', name: 'A', project: project(t) })).ok);
  const [session] = (await one.list()).sessions;
  assert.ok(session);
  const closed = once(ws, 'close');
  process.kill(one.started.pid, 'SIGTERM');
  await closed;
  await until(() => gone(one.started.pid));
  assert.ok(gone(session.metroPid));
  assert.ok(!existsSync(one.path));
  assert.equal((await two.list()).pid, two.started.pid);
});

test('only a valid newer hello replaces a live host and late handshakes cannot take it back', async t => {
  const { connect, open, list } = await server(t);
  const initial = await connect('one');
  const retired = once(initial, 'close');
  const late = open();
  await once(late, 'open');
  assert.equal((await list()).host?.hostRunId, 'one');
  const next = await connect('two');
  await retired;
  const closed = once(late, 'close');
  late.send(JSON.stringify({ version: 1, hostRunId: 'late', capabilities: [], sharedResources: [] }));
  await closed;
  assert.equal((await list()).host?.hostRunId, 'two');
  next.close();
});

test('a host that stops responding to pings is retired', { timeout: 5000 }, async t => {
  const transport = await listenHost(100);
  t.after(() => transport.close());
  const url = new URL(transport.connectUrl);
  const ws = new WebSocket('ws://127.0.0.1:' + url.searchParams.get('port') + '/host', {
    autoPong: false, headers: { authorization: 'Bearer ' + url.searchParams.get('token') },
  });
  await once(ws, 'open');
  const closed = once(ws, 'close');
  ws.send(JSON.stringify({ version: 1, hostRunId: 'stall', capabilities: [], sharedResources: [] }));
  await until(() => !!transport.current);
  await closed;
  await until(() => !transport.current);
});

test('CLI and TypeScript share action selectors, explicit refs and wait over the socket', async t => {
  const { client, home, connect } = await server(t);
  const ws = await connect('android', ['press', 'fill']);
  const ops: string[] = [];
  ws.on('message', data => {
    const frame = hostCommandSchema.parse(JSON.parse(data.toString()));
    const { version, op, hostRunId, sessionId, generation, requestId } = frame.request;
    ops.push(op);
    const base = { version, op, hostRunId, sessionId, generation, requestId, ok: true };
    if (op === 'inspect') {
      ws.send(JSON.stringify({ ...base, tree: { source: 'native', revision: 1, nodes: [
        { elementId: 'n', role: 'input', testID: 'title', text: 'a b', visibility: 'hidden' },
      ] } }));
    } else if (op === 'press' || op === 'fill') {
      if (frame.request.op === 'fill') assert.equal(frame.request.text, '');
      ws.send(JSON.stringify({ ...base, action: { method: 'native',
        handlerDelivered: 'unknown', changeObserved: 'unknown', nativeConfirmed: 'unknown' } }));
    } else answer(ws, frame);
  });
  const created = await client.request({ op: 'create', name: 'A', project: project(t) });
  assert.ok(created.ok && created.op === 'create');
  const { hostRunId, sessionId, generation } = created;
  const ref = { hostRunId, sessionId, generation, revision: 1, elementId: 'n' };
  const cli = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath,
      [join(import.meta.dirname, '../../bin/rnbox'), ...args, '--json'], { env: { ...process.env, RNBOX_HOME: home } });
    return JSON.parse(stdout);
  };
  assert.equal((await cli('wait', 'A', '--test-id', 'title', '--text', 'a b')).tree.revision, 1);
  assert.ok((await cli('press', 'A', '--ref', JSON.stringify(ref))).ok);
  assert.ok((await cli('fill', 'A', '--test-id', 'title', '--text', '')).ok);
  assert.ok((await client.request({ op: 'press', target: 'A', testID: 'title' })).ok);
  await assert.rejects(cli('press', 'A', '--ref', JSON.stringify(ref), '--test-id', 'title'));
  await assert.rejects(cli('wait', 'A'));
  await assert.rejects(cli('fill', 'A', '--test-id', 'title'));
  assert.deepEqual(ops, ['create', 'inspect', 'press', 'inspect', 'fill', 'inspect', 'press']);
});

test('Relay example verifies the draft and its neighbor without asking for a window', async t => {
  const { client, home, connect } = await server(t);
  const ws = await connect('relay', ['press', 'fill']);
  let editor: string | undefined;
  let title = '';
  const actions: string[] = [];
  ws.on('message', data => {
    const frame = hostCommandSchema.parse(JSON.parse(data.toString()));
    const { version, op, hostRunId, sessionId, generation, requestId } = frame.request;
    if (op === 'create') return answer(ws, frame);
    const base = { version, op, hostRunId, sessionId, generation, requestId, ok: true };
    if (op === 'inspect') {
      const editing = sessionId === editor;
      const ids = editing ? (title ? ['title', 'discard'] : ['title']) : ['create'];
      ws.send(JSON.stringify({ ...base, tree: {
        source: 'native', revision: editing ? (title ? 3 : 2) : 1,
        nodes: ids.map(testID => ({ elementId: testID, role: 'View', visibility: 'hidden',
          testID, text: testID === 'title' ? title : undefined })),
      } }));
      return;
    }
    actions.push(op);
    if (frame.request.op === 'press') editor = sessionId;
    if (frame.request.op === 'fill') {
      assert.equal(sessionId, editor);
      title = frame.request.text;
    }
    ws.send(JSON.stringify({ ...base, action: { method: 'native', handlerDelivered: 'unknown',
      changeObserved: title ? 'yes' : 'unknown', nativeConfirmed: title ? 'yes' : 'unknown' } }));
  });
  for (const name of ['A', 'B']) assert.ok((await client.request({ op: 'create', project: project(t), name })).ok);
  await promisify(execFile)(process.execPath, [join(import.meta.dirname, '../../examples/relay.mjs')],
    { env: { ...process.env, RNBOX_HOME: home } });
  assert.deepEqual(actions, ['press', 'fill']);
});

test('resource declarations belong to one authenticated upgrade and cannot be silently replaced', async t => {
  const { list, open, connect } = await server(t);
  const header = '1;network=shared;files=shared;mmkv=unsupported;cookies=shared;asyncStorage=isolated';
  const sharedResources = ['files', 'network', 'cookies'];
  const hello = { version: 1, hostRunId: 'current', capabilities: ['create'], sharedResources };
  const ws = open(undefined, header);
  await once(ws, 'open');
  ws.send(JSON.stringify(hello));
  await until(async () => (await list()).host?.hostRunId === 'current');
  const original = (await list()).host;
  assert.deepEqual(original?.resources, { asyncStorage: 'isolated', mmkv: 'unsupported',
    files: 'shared', cookies: 'shared', network: 'shared' });
  for (const value of [[header, header], header.replace('mmkv=unsupported', 'mmkv=shared'),
    header.replace('mmkv=unsupported', 'mmkv=isolated'), header.replace('files=shared', 'files=unknown'),
    header.replace('mmkv', 'other'), header]) {
    const bad = open(undefined, value);
    await once(bad, 'open');
    const closed = once(bad, 'close');
    bad.send(JSON.stringify({ ...hello, hostRunId: value === header ? 'current' : 'candidate' }));
    await closed;
    assert.deepEqual((await list()).host, original);
  }
  const retired = once(ws, 'close');
  const legacy = await connect('candidate');
  await retired;
  assert.deepEqual((await list()).host?.resources, { asyncStorage: 'unknown', mmkv: 'unknown',
    files: 'unknown', cookies: 'unknown', network: 'shared' });
  legacy.close();
});

test('isolation is enforced before Metro and native dispatch across IPC, reset and host changes', async t => {
  const { list, client, home, open, connect } = await server(t);
  const ws = open(undefined, '1;asyncStorage=isolated;mmkv=shared;files=shared;cookies=shared;network=shared');
  await once(ws, 'open');
  ws.send(JSON.stringify({ version: 1, hostRunId: 'first', capabilities: ['create', 'reset', 'destroy'],
    sharedResources: ['files', 'network', 'cookies', 'mmkv'] }));
  await until(async () => (await list()).host?.hostRunId === 'first');
  const sent: string[] = [];
  const reply = (socket: WebSocket) => socket.on('message', data => {
    const frame = hostCommandSchema.parse(JSON.parse(data.toString()));
    sent.push(frame.request.op);
    answer(socket, frame);
  });
  reply(ws);
  const root = project(t);
  const create = { op: 'create' as const, project: root, name: 'A' };
  const failed = await client.request({ ...create, requireIsolated: ['mmkv', 'asyncStorage', 'files'] });
  assert.ok(!failed.ok && 'error' in failed);
  assert.equal(failed.error.code, 'UNSUPPORTED');
  assert.equal(failed.error.outcome, 'rejected');
  assert.deepEqual(failed.error.resources, { mmkv: 'shared', files: 'shared' });
  assert.deepEqual((await list()).sessions, []);
  assert.equal(existsSync(join(root, 'pid')), false);
  assert.deepEqual(sent, []);
  const created = await client.request({ ...create, requireIsolated: ['asyncStorage'] });
  assert.ok(created.ok && created.op === 'create');
  for (const name of ['B', 'C']) assert.ok((await client.request({ ...create, name })).ok);
  const other = new Client(home);
  const before = (await list()).sessions;
  assert.deepEqual(before.map(s => s.requireIsolated), [['asyncStorage'], undefined, undefined]);
  const reset = { op: 'reset' as const, target: 'A' };
  const denied = await other.request({ ...reset, requireIsolated: ['cookies'] });
  assert.ok(!denied.ok && 'error' in denied && denied.error.outcome === 'rejected');
  assert.deepEqual(denied.error.resources, { cookies: 'shared' });
  assert.deepEqual((await list()).sessions, before);
  assert.deepEqual(sent, ['create', 'create', 'create']);
  assert.ok((await other.request(reset)).ok);
  assert.ok((await other.request({ ...reset, target: 'B', requireIsolated: ['asyncStorage'] })).ok);
  assert.deepEqual((await list()).sessions.map(s => [s.generation, s.requireIsolated]),
    [[2, ['asyncStorage']], [2, ['asyncStorage']], [1, undefined]]);
  assert.ok((await client.request({ op: 'destroy', target: 'B' })).ok);
  assert.ok((await client.request({ ...create, name: 'B' })).ok);
  assert.equal((await list()).sessions.find(s => s.name === 'B')?.requireIsolated, undefined);
  const next = await connect('second');
  reply(next);
  assert.deepEqual((await list()).sessions, []);
  const previous = { hostRunId: 'first', sessionId: created.sessionId, generation: 2 };
  const report = await client.diagnose(previous);
  assert.ok(report.ok && 'resources' in report);
  assert.deepEqual(report.resources, { asyncStorage: 'isolated', mmkv: 'shared',
    files: 'shared', cookies: 'shared', network: 'shared' });
  const stale = await client.request({ ...reset, target: previous, requireIsolated: ['asyncStorage'] });
  assert.ok(!stale.ok && 'error' in stale && stale.error.code === 'STALE_SESSION');
  const unsupported = await client.request({ ...create, requireIsolated: ['asyncStorage'] });
  assert.ok(!unsupported.ok && 'error' in unsupported);
  assert.deepEqual(unsupported.error.resources, { asyncStorage: 'unknown' });
  assert.ok((await client.request(create)).ok);
  assert.equal((await list()).sessions[0]?.requireIsolated, undefined);
});

test('CLI reports resource states and preserves guarded create/reset requirements on the wire to the daemon', async t => {
  const { home, open, list } = await server(t);
  const ws = open(undefined, '1;asyncStorage=isolated;mmkv=unsupported;files=shared;cookies=shared;network=shared');
  await once(ws, 'open');
  ws.send(JSON.stringify({ version: 1, hostRunId: 'cli', capabilities: ['create', 'reset'],
    sharedResources: ['files', 'network', 'cookies'] }));
  await until(async () => (await list()).host?.hostRunId === 'cli');
  const sent: string[] = [];
  ws.on('message', data => {
    const frame = hostCommandSchema.parse(JSON.parse(data.toString()));
    sent.push(frame.request.op);
    answer(ws, frame);
  });
  const cwd = project(t);
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [
    join(import.meta.dirname, '../../bin/rnbox'), 'session', ...args, '--json',
  ], { cwd, env: { ...process.env, RNBOX_HOME: home, RNBOX_NO_UPDATE_CHECK: '1' } });
  await cli('create', 'A', '--require-isolated', 'asyncStorage');
  await assert.rejects(cli('reset', 'A', '--require-isolated', 'mmkv,files'), (error: any) => {
    assert.equal(error.code, 1);
    const result = JSON.parse(error.stdout);
    assert.equal(result.error.code, 'UNSUPPORTED');
    assert.equal(result.error.outcome, 'rejected');
    assert.deepEqual(result.error.resources, { mmkv: 'unsupported', files: 'shared' });
    return true;
  });
  await cli('reset', 'A', '--require-isolated', 'asyncStorage');
  const status = JSON.parse((await cli('list')).stdout);
  assert.equal(status.host.resources.mmkv, 'unsupported');
  assert.deepEqual(status.sessions[0].requireIsolated, ['asyncStorage']);
  assert.equal(status.sessions[0].generation, 2);
  assert.deepEqual(sent, ['create', 'reset']);
});
