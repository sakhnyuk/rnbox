import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { Client } from '../src/client.js';
import { TransferGate } from '../src/local-channel.js';
import { socketPath } from '../src/socket.js';
import { hostCommandSchema, type Request } from '../src/protocol.js';
import type { Visual } from '../src/visual-api.js';
import { project, temp } from './fixture.js';

const examples = readFileSync(new URL('../../examples/screen-android.jsonl', import.meta.url), 'utf8')
  .trim().split('\n').map(line => JSON.parse(line));

async function setup(t: TestContext) {
  const home = temp(t);
  const saved: Parameters<Visual['saveScreenshot']>[0][] = [];
  const client = new Client(home, async () => ({
    async saveScreenshot(input) {
      saved.push(input);
      return { path: input.out, metadataPath: input.out + '.json' };
    },
    async panel() { assert.fail(); },
    async diff() { return assert.fail(); },
  }));
  const { started, terminate } = await client.startOwned();
  t.after(terminate);
  const url = new URL(started.connectUrl);
  const ws = new WebSocket('ws://127.0.0.1:' + url.searchParams.get('port') + '/host',
    { headers: { authorization: 'Bearer ' + url.searchParams.get('token') } });
  await once(ws, 'open');
  const sent: Request[] = [];
  const control: { block?: (r: Request) => boolean } = {};
  ws.on('message', data => {
    const { request } = hostCommandSchema.parse(JSON.parse(data.toString()));
    sent.push(request);
    if (control.block?.(request)) return;
    const { hostRunId, sessionId, generation, version, requestId, op } = request;
    const result = { hostRunId, sessionId, generation, version, requestId, op, ok: true };
    const { image, png } = examples[request.op === 'screenshot' && request.ref ? 12 : 10];
    const fields = request.op === 'screenshot' ? { image, png } : request.op === 'inspect'
      ? { tree: { ...examples[6].tree, route: { source: 'native', name: 'Home' } } }
      : request.op === 'cancelCapture' ? { captureId: request.captureId } : {};
    ws.send(JSON.stringify({ ...result, ...fields }));
  });
  ws.send(JSON.stringify(examples[0]));
  async function list() {
    const result = await client.request({ op: 'list' });
    assert.ok(result.ok && result.op === 'list');
    return result;
  }
  const deadline = performance.now() + 5000;
  while (!(await list()).host) assert.ok(performance.now() < deadline);
  const root = project(t);
  for (const name of ['A', 'B']) assert.ok((await client.request({ op: 'create', name, project: root })).ok);
  assert.ok((await client.request({ op: 'show', target: 'B' })).ok);
  return { home, client, sent, saved, list, control, ws };
}

test('PNG delivery to a client uses only its local path, exposes metadata after restore and no pixels', async t => {
  const { home, client, sent, saved, list } = await setup(t);
  const out = join(home, 'client-only.png');
  const result = await client.screenshot('A', { out, testID: 'title' });
  assert.ok(result.ok && result.metadata.image.elementId === 'e1');
  assert.equal(result.metadata.sessionId, (await list()).sessions[0]!.sessionId);
  assert.equal(saved[0]?.out, out);
  assert.equal(saved[0]?.png.toString('base64'), examples[12].png);
  assert.ok(!JSON.stringify(result).includes(examples[12].png));
  assert.ok(!JSON.stringify(sent).includes('client-only'));
  const status = await list();
  assert.deepEqual(status.sessions[0]?.route, { name: 'Home', revision: 1 });
  assert.ok(status.sessions[1]?.shown);
  await client.request({ op: 'show', target: 'B', pin: true });
  const blocked = await client.screenshot('A', { out });
  assert.ok(!blocked.ok && 'error' in blocked && blocked.error.code === 'WINDOW_BUSY');
  assert.equal(saved.length, 1);
});

test('withDevice holds the window through callback, exception and cooperative timeout', async t => {
  const { client, list } = await setup(t);
  const result = await client.withDevice('A', async ({ address }) => {
    const state = await list();
    assert.equal(state.window.active, 'withDevice');
    assert.deepEqual(state.window.owner, address);
    const busy = await client.request({ op: 'destroy', target: 'B' });
    assert.ok(!busy.ok && 'error' in busy && busy.error.code === 'SESSION_BUSY');
    return 42;
  });
  assert.equal(result, 42);
  assert.ok((await list()).sessions[1]?.shown);
  await assert.rejects(client.withDevice('A', async () => { throw new Error('user callback'); }), /user callback/);
  assert.ok((await list()).sessions[1]?.shown);
  const stopped = Promise.withResolvers<void>();
  await assert.rejects(client.withDevice('A', async ({ signal }) => {
    await once(signal, 'abort');
    stopped.resolve();
  }, { timeoutMs: 250 }), { code: 'TIMEOUT' });
  await stopped.promise;
  assert.ok((await list()).sessions[1]?.shown);
});

test('lease connection loss after grant blocks a new owner', async t => {
  const { home, client, list } = await setup(t);
  const socket = createConnection(socketPath(home));
  socket.write(JSON.stringify({ op: 'withDevice', target: 'A' }) + '\n');
  const [message] = await once(socket, 'data');
  assert.equal(JSON.parse(message).op, 'acquired');
  socket.destroy();
  const response = await client.request({ op: 'show', target: 'B', switch: true });
  assert.ok(!response.ok && 'error' in response && response.error.code === 'WINDOW_BUSY');
  assert.ok((await list()).window.uncertain);
});

test('client disconnect cancels native capture and releases transfer slot after acknowledgement', async t => {
  const { home, client, saved, control } = await setup(t);
  const abort = new AbortController();
  const start = Promise.withResolvers<void>();
  const cancel = Promise.withResolvers<void>();
  control.block = r => {
    if (r.op === 'screenshot') { start.resolve(); return true; }
    if (r.op === 'cancelCapture') cancel.resolve();
    return false;
  };
  const pending = client.screenshot('A', { out: join(home, 'aborted.png'), signal: abort.signal });
  await start.promise;
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await cancel.promise;
  delete control.block;
  assert.equal(saved.length, 0);
  assert.ok((await client.screenshot('A', { out: join(home, 'next.png') })).ok);
});

test('global PNG slot blocks another run until drain, losing a waiter does not steal it', async () => {
  const gate = new TransferGate();
  const abort = new AbortController();
  assert.ok(await gate.acquire(new AbortController().signal));
  const removed = gate.acquire(abort.signal);
  const next = gate.acquire(new AbortController().signal);
  abort.abort();
  assert.equal(await removed, false);
  assert.equal(await Promise.race([next, Promise.resolve('blocked')]), 'blocked');
  gate.release();
  assert.ok(await next);
  gate.release();
});
