import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, lstatSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { discover, metroChannel, select } from '@rnbox/client/session-channel';
import * as wire from '@rnbox/client/session';

import { embeddedApp } from '../src/app/embedded.js';
import { localApp, metro } from './embedded-fixture.js';
import { temp } from './fixture.js';

type Metro = Awaited<ReturnType<typeof metro>>;

async function openPoll(app: Metro, peer: Awaited<ReturnType<Metro['attach']>>) {
  const received = once(app.server, 'request');
  const response = peer.poll();
  const [req, res] = await received;
  if (!req.readableEnded) await once(req, 'end');
  await setImmediate();
  assert.equal(res.writableEnded, false);
  async function abort() {
    const closed = once(res, 'close');
    res.socket.destroy();
    await Promise.all([closed, assert.rejects(response, { code: 'ECONNRESET' })]);
    assert.equal(res.writableFinished, false);
  }
  return { response, abort };
}

test('an aborted poll immediately retires only its binding and never replays an outstanding press', async t => {
  const app = await metro(t), peer = await app.attach();
  await peer.publish();
  const channel = metroChannel(select(await discover(app.root)));
  const ref = { runtime: peer.binding.runtime, root: randomUUID(), element: randomUUID(), testID: 'button' };
  const writing = assert.rejects(channel.call({ op: 'press', ref }, 3000), { code: 'DISCONNECTED', outcome: 'unknown' });
  const sent = (await peer.poll()).message;
  assert(sent?.type === 'request' && sent.command.op === 'press');
  const poll = await openPoll(app, peer);
  const live = await app.attach({ ...app.hello, instanceId: randomUUID(), runtime: randomUUID() });
  await live.publish();
  const both = await discover(app.root);
  assert.throws(() => select(both), { code: 'AMBIGUOUS_TARGET' });
  await Promise.all([poll.abort(), writing]);
  const remaining = await discover(app.root);
  assert.deepEqual(select(remaining).peer.binding, live.binding);
  assert.throws(() => select(remaining, peer.binding.targetId), { code: 'STALE_TARGET' });
  await assert.rejects(channel.status(2000), { code: 'STALE_TARGET' });
  assert.equal((await peer.reply(sent.id, {})).status, 409);
  assert.equal((await peer.poll()).status, 409);
});

test('a poll lost after its complete body but before installation rejects a queued write', async t => {
  const app = await metro(t), peer = await app.attach();
  await peer.publish();
  const channel = metroChannel(select(await discover(app.root)));
  const ref = { runtime: peer.binding.runtime, root: randomUUID(), element: randomUUID(), testID: 'button' };
  const writing = assert.rejects(channel.call({ op: 'press', ref }, 3000), { code: 'DISCONNECTED', outcome: 'rejected' });
  await assert.rejects(channel.call({ op: 'inspect' }, 2000), { code: 'SESSION_BUSY' });
  app.server.prependOnceListener('request', req => req.once('end', () => req.socket.destroy()));
  await assert.rejects(peer.poll(), { code: 'ECONNRESET' });
  await writing;
  assert.deepEqual(await discover(app.root), []);
});

test('idle replies and closing a replaced poll preserve discovery until an active poll aborts', async t => {
  const app = await metro(t), peer = await app.attach();
  await peer.publish();
  // Advance only poll timeouts. Keep the refreshable peer lease on a real timer.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (let i = 0; i < 2; i++) {
    const poll = await openPoll(app, peer);
    t.mock.timers.tick(10000);
    assert.equal((await poll.response).status, 204);
  }
  t.mock.timers.reset();
  assert.deepEqual(select(await discover(app.root)).peer.binding, peer.binding);
  const old = await openPoll(app, peer);
  assert.equal((await peer.poll()).status, 409);
  const replacement = await app.attach({ ...app.hello, runtime: randomUUID() });
  assert.equal((await old.response).status, 204);
  await replacement.publish();
  assert.equal(replacement.binding.targetId, peer.binding.targetId);
  assert.equal((await peer.poll()).status, 409);
  assert.deepEqual(select(await discover(app.root)).peer.binding, replacement.binding);
  const idle = await openPoll(app, replacement);
  await idle.abort();
  assert.deepEqual(await discover(app.root), []);
});

test('only a local native POST with the current project and build can open discovery', async t => {
  const { root, hello, send, port, server } = await metro(t);
  assert.deepEqual(await discover(root), []);
  for (const [key, value] of Object.entries({ Origin: 'null', 'Sec-Fetch-Site': 'same-origin', Forwarded: 'for=127.0.0.1',
    'X-Forwarded-Host': 'localhost', Via: 'proxy', 'X-RNBox-Native': '6', 'Content-Type': 'text/plain',
    Host: 'local.example:' + port, Cookie: 'dummy', 'Content-Encoding': 'gzip' })) {
    assert.equal((await send(hello, { [key]: value })).status, 403, key);
  }
  assert.equal((await send(hello, { host: '127.0.0.1:1' })).status, 403);
  assert.equal((await send(hello, {}, undefined, 'GET')).status, 403);
  assert.equal((await send(hello, {}, '/__rnbox/v7?debug')).status, 404);
  assert.equal((await send({ ...hello, projectId: '0'.repeat(64) })).status, 403);
  assert.equal((await send({ ...hello, platform: 'ios' }, { host: '10.0.2.2:' + port })).status, 403);
  assert.equal((await send({ ...hello, version: 6 })).status, 426);
  assert.equal((await send({ ...hello, probeVersion: '0.0.0' })).status, 426);
  assert.equal((await send({ ...hello, policy: {} })).status, 400);
  assert.equal((await send({ version: 7, op: 'list' })).status, 400);
  assert.equal((await send(Buffer.from([0xff]))).status, 400);
  assert.equal((await send(hello, { 'Content-Length': String(wire.maxBytes + 1) })).status, 413);
  // Exercise a nonlocal socket without opening a LAN listener.
  server.prependOnceListener('request', req => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: '192.0.2.3' });
  });
  assert.equal((await send(hello)).status, 403);
  assert.deepEqual(await discover(root), []);
});

test('discovery waits for ready and scopes status to the live checkout, Metro and app instance', async t => {
  const a = await metro(t), b = await metro(t, a.root), other = await metro(t);
  const first = await a.attach(), second = await b.attach({ ...b.hello, platform: 'ios' });
  assert.deepEqual(await discover(a.root), []);
  await first.publish();
  const selected = select(await discover(a.root));
  assert.equal(lstatSync(selected.path).mode & 0o777, 0o600);
  assert.deepEqual((await metroChannel(selected).status(2000)).binding, first.binding);
  await second.publish();
  const variant = await a.attach({ ...a.hello, appId: 'dev.example.beta', instanceId: randomUUID(), runtime: randomUUID() });
  await variant.publish();
  const all = await discover(a.root);
  assert.equal(all.length, 3);
  assert.throws(() => select(all), { code: 'AMBIGUOUS_TARGET' });
  assert.deepEqual(select(all, second.binding.targetId).peer.binding, second.binding);
  assert.deepEqual(await discover(other.root), []);
  assert.equal((await other.send(first.ready)).status, 409);
  assert.equal((await second.disconnect()).status, 204);
  assert.equal((await variant.disconnect()).status, 204);
  assert.deepEqual(select(await discover(a.root)).peer.binding, first.binding);
  await a.close();
  assert.equal(existsSync(selected.path), false);
  const fresh = await metro(t, other.root, a.port);
  assert.equal((await fresh.send(a.hello)).status, 403);
  assert.equal((await fresh.send(first.ready)).status, 409);
  assert.deepEqual(await discover(a.root), []);
});

test('a Metro reload preserves the target but invalidates the previous SDK connection and node references', async t => {
  const host = await localApp(t, temp(t));
  const original = embeddedApp(host.destination);
  t.after(() => original.close());
  const before = await original.inspect();
  const ref = before.nodes[0]!.ref;

  const reloaded = await host.attach({ ...host.hello, runtime: randomUUID() });
  await reloaded.publish();
  const current = embeddedApp(select(await discover(host.root), before.targetId));
  t.after(() => current.close());
  const status = await current.status();
  assert.equal(status.targetId, before.targetId);
  assert.notEqual(status.runtime, before.runtime);
  assert.notEqual(status.connectionId, before.connectionId);
  await assert.rejects(original.inspect(), { code: 'STALE_TARGET' });
  await assert.rejects(current.press(ref), { code: 'STALE_REF', outcome: 'rejected' });

  const next = current.inspect();
  const { message } = await reloaded.poll();
  assert(message?.type === 'request' && message.command.op === 'inspect');
  await reloaded.reply(message.id, host.results.inspect);
  assert.equal((await next).runtime, status.runtime);
});

test('the actual long poll and IPC pair consume replies once and reject stale work', async t => {
  const app = await metro(t), first = await app.attach();
  await first.publish();
  const channel = metroChannel(select(await discover(app.root)));
  // Treat the IPC boundary as untyped even when TypeScript callers are restricted.
  await assert.rejects(channel.call(JSON.parse('{"op":"eval","source":"dummy"}'), 2000), { code: 'INVALID_REQUEST' });
  const poll = first.poll();
  const result = channel.call({ op: 'inspect' }, 3000);
  const { message } = await poll;
  assert(message?.type === 'request' && message.command.op === 'inspect');
  const snapshot = { appState: 'active', nodes: [] };
  assert.equal((await first.reply(randomUUID(), snapshot)).status, 409);
  assert.equal((await first.reply(message.id, snapshot)).status, 204);
  assert.deepEqual(await result, snapshot);
  assert.equal((await first.reply(message.id, snapshot)).status, 409);
  const ref = { root: randomUUID(), element: randomUUID(), testID: 'field', runtime: String(randomUUID()) };
  await assert.rejects(channel.call({ op: 'press', ref }, 2000), { code: 'STALE_REF' });
  ref.runtime = first.binding.runtime;
  await assert.rejects(channel.call({ op: 'fill', value: 'dummy', ref }, 2000), { code: 'UNAVAILABLE' });
  const writing = assert.rejects(channel.call({ op: 'press', ref }, 3000), { code: 'DISCONNECTED', outcome: 'unknown' });
  const sent = (await first.poll()).message;
  assert(sent?.type === 'request' && sent.command.op === 'press');
  const replacement = await app.attach({ ...app.hello, runtime: randomUUID() });
  await writing;
  assert.equal(first.binding.targetId, replacement.binding.targetId);
  assert.notEqual(first.binding.connectionId, replacement.binding.connectionId);
  assert.equal((await first.reply(sent.id, {})).status, 409);
  await replacement.publish();
  await assert.rejects(channel.status(2000), { code: 'STALE_TARGET' });
  const newPoll = replacement.poll();
  const next = metroChannel(select(await discover(app.root)));
  const rejected = assert.rejects(next.call({ op: 'inspect' }, 3000), { code: 'BAD_RESPONSE' });
  const request = (await newPoll).message;
  assert(request?.type === 'request' && request.command.op === 'inspect');
  await replacement.reply(request.id, { appState: 'active', nodes: [
    { root: ref.root, element: ref.element, type: 'input', secure: true, value: 'dummy' },
  ] });
  await rejected;
});

test('an expired queued command never reaches a late poll or a new server at the same port', async t => {
  const first = await metro(t), peer = await first.attach();
  await peer.publish();
  const destination = select(await discover(first.root));
  const channel = metroChannel(destination);
  await assert.rejects(channel.call({ op: 'inspect' }, 50), { code: 'TIMEOUT' });
  const waiting = peer.poll();
  const reply = channel.call({ op: 'inspect' }, 3000);
  const message = (await waiting).message;
  assert(message?.type === 'request' && message.timeoutMs > 50);
  await peer.reply(message.id, { appState: 'active', nodes: [] });
  await reply;
  await first.close();
  const fresh = await metro(t, first.root, first.port);
  const next = await fresh.attach(first.hello);
  await next.publish();
  assert.notEqual(next.binding.targetId, peer.binding.targetId);
  assert.equal((await fresh.send(peer.ready)).status, 409);
  assert.throws(() => select([destination], next.binding.targetId), { code: 'STALE_TARGET' });
  await assert.rejects(channel.status(2000), { code: 'DISCONNECTED' });
});

test('cancellation reaches the next poll without redelivering a dispatched write', async t => {
  const app = await metro(t), peer = await app.attach();
  await peer.publish();
  const channel = metroChannel(select(await discover(app.root)));
  const ref = { runtime: peer.binding.runtime, root: randomUUID(), element: randomUUID(), testID: 'button' };
  const abort = new AbortController();
  const writing = assert.rejects(channel.call({ op: 'press', ref }, 3000, abort.signal), { code: 'CANCELLED', outcome: 'unknown' });
  const sent = (await peer.poll()).message;
  assert(sent?.type === 'request');
  await assert.rejects(channel.call({ op: 'inspect' }, 1000), { code: 'SESSION_BUSY' });
  const next = peer.poll();
  abort.abort();
  await writing;
  assert.deepEqual((await next).message, { version: 7, type: 'cancel', binding: peer.binding, id: sent.id });
  assert.equal((await peer.reply(sent.id, {})).status, 409);
  const waiting = peer.poll();
  await peer.disconnect();
  assert.equal((await waiting).status, 204);
  assert.deepEqual(await discover(app.root), []);
});
