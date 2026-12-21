import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { operation } from '@rnbox/client';
import type { Command } from '@rnbox/client/embedded';
import { embeddedApp } from '../src/app/index.js';
import { exampleResults, embeddedFixture, installationFixture } from './embedded-fixture.js';

test('every operation checks capability, success, refusal and malformed result', async (t) => {
  const { attach, ready, listener } = await embeddedFixture(t);
  const data = exampleResults();
  const peer = await attach();
  const generation = await ready();
  const { root, element, tag } = data.inspect.nodes[0]!;
  const ref = { root, element, tag, runtime: generation.runtime, testID: 'title' };
  const cases: Command[] = [
    { op: 'press', ref },
    { op: 'fill', ref, value: 'test' },
    { op: 'owners', ref },
    { op: 'inspect' },
    { op: 'logs' },
    { op: 'errors' },
    { op: 'react', ref },
    { op: 'profile', mode: 'read' },
    { op: 'network', mode: 'read' },
  ];
  assert.deepEqual(cases.map((q) => q.op).sort(), [...operation.options].sort());
  for (const q of cases) {
    const call = () => listener.call(generation, q, 1000);
    const success = call();
    const frame = await peer.next();
    assert.deepEqual(frame.command, q);
    peer.reply(frame.id, data[q.op]);
    assert.deepEqual(await success, data[q.op]);
    const denied = assert.rejects(call(), { code: 'UNSUPPORTED', outcome: 'rejected' });
    peer.socket.send(
      JSON.stringify({ id: (await peer.next()).id, ok: false, code: 'UNSUPPORTED', outcome: 'rejected' }),
    );
    await denied;
    const invalid = assert.rejects(call(), { code: 'BAD_RESPONSE' });
    peer.reply((await peer.next()).id, { ...data[q.op], unexpected: true });
    await invalid;
  }
  peer.socket.terminate();
  await once(peer.socket, 'close');
  const limited = await attach({ capabilities: [], unavailable: operation.options });
  const next = await ready(generation.connectionId);
  let requests = 0;
  limited.socket.on('message', () => requests++);
  for (const q of cases) await assert.rejects(listener.call(next, q, 1000), { code: 'UNSUPPORTED' });
  assert.equal(requests, 0);
});

test('reject downgrade, policy drift, wrong installation and second peer', async (t) => {
  const { attach, ready, item } = await embeddedFixture(t);
  for (const bad of [
    { version: 1 as never },
    { installationId: randomUUID() },
    { platform: 'ios' as const },
    { policy: { ...item.policy, testData: false } },
    { capabilities: ['inspect', 'inspect'] as ['inspect', 'inspect'] },
  ]) {
    const p = await attach(bad);
    await once(p.socket, 'close');
  }
  await attach();
  const first = await ready();
  const second = await attach();
  await once(second.socket, 'close');
  assert.equal((await ready()).connectionId, first.connectionId);
});

test('late write response never completes a new request or replays on reconnect', async (t) => {
  const { attach, ready, listener } = await embeddedFixture(t);
  const p = await attach();
  const peer = await ready();
  const data = exampleResults();
  const { root, element, tag } = data.inspect.nodes[0]!;
  const ref = { root, element, tag, runtime: peer.runtime, testID: 'title' };
  const q = { op: 'fill', ref, value: 'draft' } as const;
  const timed = assert.rejects(listener.call(peer, q, 100), { code: 'TIMEOUT', outcome: 'unknown' });
  const old = await p.next();
  await assert.rejects(listener.call(peer, q, 1000), { code: 'BUSY', outcome: 'rejected' });
  await timed;
  const inspect = listener.call(peer, { op: 'inspect' }, 1000);
  const current = await p.next();
  p.reply(old.id, data.fill);
  p.reply(current.id, data.inspect);
  assert.deepEqual(await inspect, data.inspect);
  const pending = assert.rejects(listener.call(peer, q, 1000), { code: 'DISCONNECTED', outcome: 'unknown' });
  await p.next();
  p.socket.terminate();
  await pending;
  const replacement = await attach({ runtime: peer.runtime });
  const next = await ready(peer.connectionId);
  await assert.rejects(listener.call(peer, q, 1000), { code: 'DISCONNECTED', outcome: 'rejected' });
  const closing = assert.rejects(listener.call(next, { op: 'inspect' }, 1000), { code: 'CLOSED' });
  assert.equal((await replacement.next()).command.op, 'inspect');
  await listener.close();
  await closing;
});

test('profile is pinned to a single connection, including a reconnect with the same runtime', async (t) => {
  const { attach, ready, listener, item } = await embeddedFixture(t);
  const p = await attach();
  const peer = await ready();
  const app = embeddedApp(item, listener);
  const recording = app.profile('start');
  p.reply((await p.next()).id, { ...exampleResults().profile, active: true });
  await recording;
  p.socket.terminate();
  await once(p.socket, 'close');
  await attach({ runtime: peer.runtime });
  await ready(peer.connectionId);
  await assert.rejects(app.profile('stop'), { code: 'STALE_TARGET' });
});

test('sensitive fields are excluded at the common API boundary', async (t) => {
  const item = installationFixture();
  item.policy.testData = false;
  const { attach, ready, listener } = await embeddedFixture(t, item);
  const p = await attach();
  await ready();
  const app = embeddedApp(item, listener);
  const data = exampleResults();
  const unsafe = assert.rejects(app.inspect(), { code: 'BAD_RESPONSE' });
  p.reply((await p.next()).id, data.inspect);
  await unsafe;
  const sentinel = 'DO_NOT_EXPORT_PRIVATE_VALUE';
  const pending = app.react();
  const props = [
    { name: 'test', value: sentinel },
    { name: 'password', value: '42' },
  ];
  p.reply((await p.next()).id, {
    ...data.react,
    components: [{ ...data.react.components[0], props, reason: sentinel }],
  });
  const result = JSON.stringify(await pending);
  assert(!result.includes(sentinel));
  assert(!result.includes('password'));
});

test('bounded parsers reject oversized or inconsistent fields', async () => {
  const wire = await import('@rnbox/client/embedded');
  const data = exampleResults();
  const ref = { root: randomUUID(), runtime: randomUUID(), element: randomUUID(), tag: 1, testID: 'x' };
  const commands = [
    { op: 'fill', ref, value: 'x'.repeat(2049) },
    { op: 'press', ref: { ...ref, testID: 'x'.repeat(257) } },
    { op: 'owners', ref: { ...ref, tag: 2 ** 31 } },
    { op: 'profile', mode: 'remove' },
    { op: 'network', mode: 'start' },
    { op: 'logs', since: -1 },
    { op: 'errors', since: 0.5 },
    { op: 'react', ref: { ...ref, element: 0 } },
    { op: 'inspect', id: 5 },
  ];
  for (const q of commands) assert(!wire.command.safeParse(q).success);
  for (const [op, bad] of Object.entries({
    inspect: { ...data.inspect, nodes: [...data.inspect.nodes, ...data.inspect.nodes] },
    fill: { ...data.fill, nativeConfirmed: true },
    press: { ...data.press, handlerDelivered: false },
    owners: { ...data.owners, owners: [...data.owners.owners, ...data.owners.owners] },
    react: { ...data.react, commits: Array(101).fill(data.react.commits![0]) },
    profile: { ...data.profile, inclusiveMs: 0 },
    network: { ...data.network, requests: Array(101).fill({}) },
    logs: { ...data.logs, lost: -1 },
    errors: { ...data.errors, nextCursor: -1 },
  }))
    assert(!wire.reply[op as keyof typeof wire.reply].safeParse(bad).success);
});

test('closing the adapter leaves a borrowed listener available', async t => {
  const {attach, ready, listener, item} = await embeddedFixture(t);
  await attach();
  const peer = await ready();
  await embeddedApp(item,listener).close();
  assert.equal((await listener.status(100)).connectionId,peer.connectionId);
});
