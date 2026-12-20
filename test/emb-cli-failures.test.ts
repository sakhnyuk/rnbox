import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { maxBytes, request } from '@rnbox/client/embedded';
import { bind, connect } from '../src/index.js';
import { startListener, stopListener } from '../src/embedded-cli/index.js';
import { cli, environment, install } from './emb-cli-fixture.js';
import { profileWindow } from './embedded-fixture.js';

async function tracked(t: TestContext, home: string, item: Awaited<ReturnType<typeof install>>['item']) {
  const child = fork(new URL('../src/embedded-cli/listener.js', import.meta.url), [], {
    env: { RNBOX_HOME: home }, execArgv: [], stdio: 'ignore',
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  child.send({ version: 5, installationId: item.installationId, platform: item.platform });
  const [reply] = await once(child, 'message');
  assert.equal(reply.started, true);
  return { child, exited, processId: reply.processId };
}

test('stop and signals release the socket, process and port, SIGKILL recovers without trusting a PID', async t => {
  const { root, home } = environment(t);
  const { item, path, port } = await install(t, root);
  assert(Buffer.byteLength(path) < 104);
  const start = () => tracked(t, home, item);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGKILL'] as const) {
    const { child, exited } = await start();
    child.kill(signal);
    await exited;
    assert.equal(existsSync(path), signal === 'SIGKILL');
  }
  const { exited, processId } = await start();
  const idle = createConnection(path);
  idle.write('{"op":');
  const closed = once(idle, 'close');
  assert((await stopListener(item, processId)).stopped);
  await closed;
  assert.equal((await exited)[0], 0);
  assert(!existsSync(path));
  const occupied = createServer().listen(port, '127.0.0.1');
  await once(occupied, 'listening');
  try {
    await assert.rejects(startListener(item), { code: 'PORT_IN_USE' });
    assert(occupied.listening && !existsSync(path));
  } finally { occupied.close(); }
  writeFileSync(path, String(process.pid), { mode: 0o600 });
  try {
    await assert.rejects(stopListener(item), { code: 'UNSAFE_STATE' });
    await assert.rejects(startListener(item), { code: 'UNSAFE_STATE' });
    assert.equal(readFileSync(path, 'utf8'), String(process.pid));
  } finally { unlinkSync(path); }
});

test('an incompatible installation cannot select a peer, bind or start a listener', async t => {
  const { root } = environment(t);
  const { item, path, dir, calls } = await install(t, root);
  const file = join(dir, 'installation.json');
  try {
    for (const version of [1, 4, 6]) {
      writeFileSync(file, JSON.stringify({ ...item, version }));
      await assert.rejects(bind({ project: root, targetId: item.installationId }), { code: 'VERSION_MISMATCH' });
      await assert.rejects(connect({ project: root }), { code: 'VERSION_MISMATCH' });
      await assert.rejects(startListener(item), { code: 'VERSION_MISMATCH' });
      assert(!existsSync(path));
      assert.deepEqual(calls, []);
    }
  } finally { writeFileSync(file, JSON.stringify(item)); }
});

test('unsafe installation, key file, socket and lock cannot authorize startup', async t => {
  const { home, root } = environment(t);
  const { item, path, dir } = await install(t, root);
  const connection = join(dir, 'connection.json');
  const lock = join(home, 'embedded', item.installationId + '.lock');
  for (const name of ['connection.json', 'installation.json']) {
    const file = join(dir, name);
    chmodSync(file, 0o644);
    try {
      await assert.rejects(startListener(item), { code: 'UNSAFE_STATE' });
      if (name === 'installation.json') assert.equal((await cli(root, ['status'], 1)).code, 'UNSAFE_STATE');
    } finally { chmodSync(file, 0o600); }
  }
  for (const file of [path, lock + '-journal', lock + '-wal', lock + '-shm']) {
    symlinkSync(connection, file);
    try { await assert.rejects(startListener(item), { code: 'UNSAFE_STATE' }); }
    finally { unlinkSync(file); }
  }
});

async function raw(path: string, message: string) {
  const socket = createConnection(path);
  socket.setTimeout(2000, () => socket.destroy());
  socket.on('error', () => socket.destroy());
  const closed = new Promise<void>(done => socket.on('close', () => done()));
  let received = '';
  socket.setEncoding('utf8').on('data', chunk => received += chunk);
  socket.write(message);
  await closed;
  return received;
}

test('one bounded IPC frame, matching address, deadline and generation before dispatch', async t => {
  const { root } = environment(t);
  const { item, attach, path, calls } = await install(t, root);
  await startListener(item);
  await attach();
  const { runtime, connectionId } = (await cli(root, ['status'])).result;
  const q = { version: 5, op: 'call', deadline: Date.now() + 10000, platform: item.platform,
    installationId: item.installationId, id: randomUUID(), connectionId, runtime,
    command: { op: 'network', mode: 'clear' } };
  const line = (value: object) => JSON.stringify(value) + '\n';
  for (const frame of [line({ ...q, id: 0 }), line(q) + line(q), 'bad\n',
    line({ ...q, extra: true }), ' '.repeat(maxBytes) + line(q)]) assert.equal(await raw(path, frame), '');
  for (const [changes, code] of [
    [{ version: 4 }, 'VERSION_MISMATCH'], [{ deadline: Date.now() - 1 }, 'TIMEOUT'], [{ runtime: randomUUID() }, 'DISCONNECTED'],
    [{ installationId: randomUUID() }, 'STALE_TARGET'], [{ connectionId: randomUUID() }, 'DISCONNECTED'],
    [{ platform: 'ios' }, 'STALE_TARGET'],
  ] as const) {
    const result = JSON.parse(await raw(path, line({ ...q, ...changes })));
    assert.deepEqual(result, { id: q.id, ok: false, code, outcome: 'rejected' });
  }
  assert.deepEqual(calls, []);
});

test('pending TS write excludes CLI, stale references and lost acknowledgments never replay', async t => {
  const { root } = environment(t);
  const { item, attach, results } = await install(t, root);
  await startListener(item);
  const socket = await attach();
  const app = await connect({ project: root });
  t.after(() => app.close());
  const ref = (await app.inspect()).nodes[0]!.ref;
  const fill = ['fill', '--test-id', 'title', '--stdin'];
  socket.removeAllListeners('message');
  const marker = randomUUID();
  let writes = 0;
  socket.on('message', data => {
    const { id, command } = request.parse(JSON.parse(data.toString()));
    if (command.op === 'inspect') socket.send(JSON.stringify({ id, ok: true, result: results.inspect }));
    if (command.op === 'fill') writes++;
  });
  const pending = assert.rejects(app.fill(ref, marker, { timeoutMs: 5000 }), { code: 'STALE_REF' });
  const [data] = await once(socket, 'message');
  const busy = await cli(root, fill, 1, marker);
  assert.equal(busy.code, 'BUSY');
  socket.send(JSON.stringify({ id: JSON.parse(data.toString()).id, ok: false, code: 'STALE_REF', outcome: 'rejected' }));
  await pending;
  const timed = await cli(root, [...fill, '--timeout-ms', '300'], 1, marker);
  assert.equal(timed.code, 'TIMEOUT');
  assert.equal(timed.outcome, 'unknown');
  assert(!JSON.stringify(timed).includes(marker));
  socket.on('message', frame => {
    const { id, command } = request.parse(JSON.parse(frame.toString()));
    if (command.op === 'fill') socket.send(JSON.stringify({ id, ok: false, code: 'STALE_REF', outcome: 'rejected' }));
  });
  assert.equal((await cli(root, fill, 1, marker)).code, 'STALE_REF');
  assert.equal(writes, 3);
  socket.terminate();
  await once(socket, 'close');
  await attach(randomUUID(), ['inspect']);
  assert.equal((await cli(root, fill, 1, marker)).code, 'UNSUPPORTED');
  await assert.rejects(app.press(ref), { code: 'UNSUPPORTED' });
});

test('an interrupted profile start keeps its owner until reconciliation, reload invalidates it', async t => {
  const { root } = environment(t);
  const local = await install(t, root);
  const targetId = local.item.installationId;
  await startListener(local.item);
  const runtime = randomUUID();
  const peer = await local.attach(runtime);
  const owner = await bind({ project: root, targetId });
  const other = await bind({ project: root, targetId });
  process.env.RNBOX_CONTEXT = owner;
  const app = await connect({ project: root });
  t.after(() => app.close());
  const result = profileWindow();
  result.active = true;
  peer.removeAllListeners('message');
  let starts = 0;
  peer.on('message', data => {
    const { id, command } = request.parse(JSON.parse(data.toString()));
    if (command.op === 'profile' && command.mode === 'start') starts++;
    else peer.send(JSON.stringify({ id, ok: true, result }));
  });
  const starting = cli(root, ['profile', 'start', '--timeout-ms', '600'], 1);
  await once(peer, 'message');
  await assert.rejects(app.profile('start'), { code: 'BUSY' });
  assert.equal((await starting).outcome, 'unknown');
  process.env.RNBOX_CONTEXT = other;
  assert.equal((await cli(root, ['profile', 'read'], 1)).code, 'SESSION_BUSY');
  assert.deepEqual(await app.profile('read'), result);
  assert.equal(starts, 1);
  process.env.RNBOX_CONTEXT = owner;
  assert.deepEqual((await cli(root, ['profile', 'read'])).result, result);
  peer.terminate();
  await once(peer, 'close');
  await local.attach(runtime);
  assert.equal((await cli(root, ['profile', 'stop'], 1)).code, 'STALE_TARGET');
  assert.equal(local.calls.length, 0);
});

test('stop during a pending action terminates the child and returns unknown without replay', async t => {
  const { root, home } = environment(t);
  const { item, path, attach } = await install(t, root);
  const { exited } = await tracked(t, home, item);
  const ws = await attach();
  const app = await connect({ project: root });
  t.after(() => app.close());
  const ref = (await app.inspect()).nodes[0]!.ref;
  ws.removeAllListeners('message');
  let count = 0;
  ws.on('message', () => { count++; });
  const pending = assert.rejects(app.press(ref), { outcome: 'unknown' });
  await once(ws, 'message');
  assert((await stopListener(item)).stopped);
  await pending;
  assert.equal((await exited)[0], 0);
  assert(!existsSync(path));
  assert.equal(count, 1);
});

test('a partial WebSocket upgrade cannot keep the child alive after shutdown', async t => {
  const { root, home } = environment(t);
  const { item, port } = await install(t, root);
  const { child, exited } = await tracked(t, home, item);
  const raw = createConnection(port, '127.0.0.1');
  raw.on('error', () => {});
  try {
    await once(raw, 'connect');
    raw.write('GET /embedded HTTP/1.1\r\n');
    child.kill('SIGTERM');
    const guard = setTimeout(() => child.kill('SIGKILL'), 4000);
    try { assert.equal((await exited)[0], 0); }
    finally { clearTimeout(guard); }
  } finally { raw.destroy(); }
});

test('ambiguous selectors and secure input never cause action frames, dropped write reports unknown', async t => {
  const { root } = environment(t);
  const local = await install(t, root);
  await startListener(local.item);
  const ws = await local.attach();
  const node = local.results.inspect.nodes[0]!;
  local.results.inspect.nodes.push({ ...node, element: randomUUID() });
  const fill = ['fill', '--test-id=title', '--stdin'];
  const marker = randomUUID();
  assert.equal((await cli(root, fill, 1, marker)).code, 'AMBIGUOUS');
  local.results.inspect.nodes.pop();
  delete node.value;
  node.secure = true;
  assert.equal((await cli(root, fill, 1, marker)).code, 'SECURE');
  assert.deepEqual(local.calls, [{ op: 'inspect' }, { op: 'inspect' }]);
  delete node.secure;
  ws.removeAllListeners('message');
  let writes = 0;
  ws.on('message', data => {
    const { id, command } = request.parse(JSON.parse(data.toString()));
    if (command.op === 'inspect') ws.send(JSON.stringify({ id, ok: true, result: local.results.inspect }));
    else {
      assert(command.op === 'fill' && command.value === marker);
      writes++;
      ws.terminate();
    }
  });
  const result = await cli(root, fill, 1, marker);
  assert.equal(result.code, 'DISCONNECTED');
  assert.equal(result.outcome, 'unknown');
  assert(!JSON.stringify(result).includes(marker));
  await local.attach();
  await cli(root, ['inspect']);
  assert.equal(writes, 1);
  assert.equal(local.calls.filter(q => q.op === 'fill').length, 0);
});
