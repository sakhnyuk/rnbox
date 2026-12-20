import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { AppError, listenEmbedded, networkLimits } from '@rnbox/client';
import { inspectorRequest } from '@rnbox/client/embedded';
import { connect, embeddedApp } from '../src/app/index.js';
import { readConnection } from '../src/app/registry.js';
import { startListener, stopListener } from '../src/embedded-cli/index.js';
import { environment, hosted, install } from './emb-cli-fixture.js';
import { networkFixture } from './emb-contract-network-fixture.js';
import { exampleResults, installationFixture } from './embedded-fixture.js';

const start = { capture: 'details', policy: 'relay' } as const;
for (const mode of ['hosted', 'embedded']) {
  test(mode + ' metadata works, inspector is unsupported without opt-in', async t => {
    const { root, home } = environment(t);
    if (mode === 'hosted') await hosted(t, home, root);
    else {
      const local = await install(t, root);
      await startListener(local.item);
      await local.attach();
    }
    const app = await connect({ project: root, networkInspector: true, testData: true });
    const net = app.networkInspector;
    assert.equal((await app.status()).networkInspector, undefined);
    await assert.rejects(net.start(start), { code: 'UNSUPPORTED' });
    await assert.rejects(net.list(), { code: 'UNSUPPORTED' });
    await assert.rejects(net.stop(), { code: 'UNSUPPORTED' });
    assert.deepEqual(await app.network(), exampleResults().network);
    await app.close();
  });
}

async function freePort() {
  const port = createServer().listen(0, '127.0.0.1');
  await once(port, 'listening');
  const address = port.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>(done => port.close(() => done()));
  return address.port;
}

const version = 5;
for (const profile of ['metadata', 'details']) {
  test(profile + ' SIGTERM releases an accepted partial upgrade, listener socket and port', async t => {
    const { home, root } = environment(t);
    const { item, port, path, dir } = await install(t, root);
    if (profile === 'details') {
      const { config } = networkFixture(item.platform, root);
      writeFileSync(dir + '/installation.json', JSON.stringify({ ...item, policy: config.installation.policy }));
    }
    const child = fork(new URL('../src/embedded-cli/listener.js', import.meta.url), [], {
      env: { RNBOX_HOME: home }, execArgv: [], stdio: 'ignore',
    });
    const exited = once(child, 'exit');
    try {
      child.send({ version: 5, installationId: item.installationId, platform: item.platform });
      const [reply] = await once(child, 'message');
      assert.equal(reply.started, true);
      const raw = createConnection(port, '127.0.0.1');
      try {
        // Pipeline a partial request behind a complete one. The 426 proves the
        // listener has accepted this very socket before we signal the child.
        raw.write('GET /embedded HTTP/1.1\r\nHost: localhost\r\n\r\nGET /embedded HTTP/1.1\r\n');
        const [data] = await once(raw, 'data');
        assert.match(data.toString(), /^HTTP\/1\.1 426 /);
        const closed = once(raw, 'close');
        child.kill('SIGTERM');
        const guard = setTimeout(() => child.kill('SIGKILL'), 4000);
        try { assert.deepEqual(await exited, [0, null]); }
        finally { clearTimeout(guard); }
        await closed;
        assert(!existsSync(path));
        const rebound = createServer().listen(port, '127.0.0.1');
        await once(rebound, 'listening');
        rebound.close();
      } finally { raw.destroy(); }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
  });

  test(profile + ' preserves authentication and closes the peer and pending write exactly once', async t => {
    const { config } = networkFixture();
    const { connection } = config;
    connection.port = await freePort();
    const options = { ...config, installation: profile === 'details' ? config.installation : installationFixture() };
    const listener = await listenEmbedded(options);
    t.after(() => listener.close());
    await assert.rejects(listenEmbedded(options), { code: 'EADDRINUSE' });
    const url = 'ws://127.0.0.1:' + connection.port + '/embedded';
    const headers = { origin: 'rnbox://embedded', authorization: 'Bearer ' + connection.token };
    for (const invalid of [{ origin: 'https://invalid.test' }, { authorization: 'Bearer wrong' }]) {
      const denied = new WebSocket(url, { headers: { ...headers, ...invalid } });
      await assert.rejects(once(denied, 'open'), /401/);
    }
    const ws = new WebSocket(url, { headers });
    const [first] = await once(ws, 'message');
    assert.deepEqual(JSON.parse(first.toString()), { version, serverToken: connection.serverToken });
    const { installationId, platform, policy } = options.installation;
    ws.send(JSON.stringify({ version, installationId, platform, policy, runtime: randomUUID(),
      capabilities: ['network'], unavailable: [] }));
    ws.ping();
    await once(ws, 'pong');
    const peer = await listener.status(1000);
    const pending = assert.rejects(listener.call(peer, { op: 'network', mode: 'clear' }, 3000),
      { code: 'CLOSED', outcome: 'unknown' });
    await once(ws, 'message');
    const closed = once(ws, 'close');
    await Promise.all([listener.close(), listener.close(), pending, closed]);
    await assert.rejects(listener.status(1000), { code: 'CLOSED' });
    await (await listenEmbedded(options)).close();
  });
}

async function localInspector(t: TestContext) {
  const { config, hello } = networkFixture();
  config.connection.port = await freePort();
  const listener = await listenEmbedded(config);
  t.after(() => listener.close());
  const app = () => embeddedApp(config.installation, listener);
  async function attach(data: unknown) {
    const socket = new WebSocket('ws://127.0.0.1:' + config.connection.port + '/embedded', {
      headers: { authorization: 'Bearer ' + config.connection.token, origin: 'rnbox://embedded' },
    });
    await once(socket, 'message');
    socket.send(JSON.stringify(data));
    return socket;
  }
  async function ready() {
    for (let i = 0; i < 100; i++) {
      if (await listener.status(100).catch(() => null)) return;
      await sleep(5);
    }
    throw new Error('No peer');
  }
  return { app, hello, attach, ready };
}

test('the inspector rejects mismatched peers, policy drift and a missing handler without downgrading', async t => {
  const { app, hello, attach, ready } = await localInspector(t);
  const { networkInspector, ...metadata } = hello;
  for (const bad of [{ ...metadata, version: 2, policy: { capabilities: ['network'], testData: false } },
    { ...hello, installationId: randomUUID() }, { ...hello, policy: { ...hello.policy, testData: true } }]) {
    const ws = await attach(bad);
    await once(ws, 'close');
  }
  const ws = await attach(metadata);
  await ready();
  const instance = app();
  await assert.rejects(instance.networkInspector.start(start), { code: 'UNSUPPORTED' });
  await instance.close();
  ws.terminate();
});

test('retention, expiry and owner checks apply even if JS timers have not fired', async t => {
  const { app, hello, attach, ready } = await localInspector(t);
  const ws = await attach(hello);
  await ready();
  let writes = 0;
  ws.on('message', data => {
    const { id, command: { action, captureId, generation } } = inspectorRequest.parse(JSON.parse(data.toString()));
    writes++;
    const fields = action === 'start' ? { cursor: 0 } : action === 'stop' ? { stopped: true } : { cleared: true };
    ws.send(JSON.stringify({ id, ok: true, result: { action, captureId, generation, ...fields } }));
  });
  const one = app(), two = app();
  const now = t.mock.method(Date, 'now', () => 1000);
  await one.networkInspector.start(start);
  await one.networkInspector.stop();
  now.mock.mockImplementation(() => 1000 + networkLimits.retentionMs - 1);
  await assert.rejects(two.networkInspector.start(start), { code: 'SESSION_BUSY' });
  now.mock.mockImplementation(() => 1000 + networkLimits.retentionMs);
  await two.networkInspector.start({ ...start, durationMs: 50 });
  await one.close();
  assert.equal(writes, 3);
  now.mock.mockImplementation(() => 1000 + 2 * networkLimits.retentionMs + 50);
  await assert.rejects(two.networkInspector.list(), e => e instanceof AppError && e.code === 'NOT_FOUND');
  await two.close();
  assert.equal(writes, 3);
});

test('an incompatible peer reports a version error and leaves the listener stoppable', async t => {
  const { root } = environment(t);
  const { item, port } = await install(t, root);
  const { processId } = await startListener(item);
  const app = await connect({ project: root });
  t.after(() => app.close());
  const { token } = readConnection(item.installationId);
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/embedded', {
    headers: { authorization: 'Bearer ' + token, origin: 'rnbox://embedded' },
  });
  await once(ws, 'message');
  ws.send(JSON.stringify({ version: 4 }));
  const [code, reason] = await once(ws, 'close');
  assert.equal(code, 1002);
  assert.equal(reason.toString(), 'VERSION_MISMATCH');
  await assert.rejects(app.status(), e => e instanceof AppError && e.code === 'VERSION_MISMATCH' && /Обновите/.test(e.hint));
  await assert.rejects(startListener(item), { code: 'VERSION_MISMATCH' });
  assert.deepEqual(await stopListener(item, processId), { stopped: true });
});
