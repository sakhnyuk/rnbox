import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { discover, metroChannel, networkLimits, select } from '@rnbox/client';
import { environment, install } from './emb-cli-fixture.js';
import { traceFixture } from './emb-contract-trace-fixture.js';
import { metro } from './embedded-fixture.js';

test('the inspector limit counts the entire HTTP envelope after resolving the pending UUID', async t => {
  const server = await metro(t);
  const peer = await server.attach();
  const { hello, start } = traceFixture('android');
  const { appId, platform, ...ready } = hello;
  assert.equal((await server.send({ ...ready, binding: peer.binding })).status, 204);
  const channel = metroChannel(select(await discover(server.root)));
  for (const extra of [0, 1]) {
    const pending = channel.call(start, 2000);
    const check = extra ? assert.rejects(pending, { code: 'TOO_LARGE', outcome: 'unknown' }) : undefined;
    const { message } = await peer.poll();
    assert(message?.type === 'request');
    const { id } = message;
    const result = { action: 'start', traceId: id, generation: 1, cursor: 0, dropped: 0 };
    const frame = JSON.stringify({ type: 'response', version: 7, binding: peer.binding, id, ok: true, result });
    const response = await server.send(Buffer.from(frame.padEnd(networkLimits.responseBytes + extra)));
    assert.equal(response.status, extra ? 413 : 204);
    if (check) await check;
    else assert.deepEqual(await pending, result);
  }
});

test('losing inspector support cancels a pending inspector operation even with network still live', async t => {
  const server = await metro(t);
  const peer = await server.attach();
  const { hello, start } = traceFixture('android');
  const { appId, platform, ...ready } = hello;
  const publish = (change = {}) => server.send({ ...ready, binding: peer.binding, ...change });
  assert.equal((await publish()).status, 204);
  const channel = metroChannel(select(await discover(server.root)));
  const check = assert.rejects(channel.call(start, 2000), { code: 'UNAVAILABLE', outcome: 'unknown' });
  const { message } = await peer.poll();
  assert(message?.type === 'request');
  await publish({ networkInspector: undefined });
  await check;
  const next = (await peer.poll()).message;
  assert(next?.type === 'cancel' && next.id === message.id);
  assert.equal((await peer.reply(message.id, {})).status, 409);
});

for (const platform of ['android','ios'] as const) {
  test(platform + ' verifies start IDs and only accepts confirmed press evidence within its generation', async t => {
    const { root } = environment(t);
    const local = await install(t, root, platform);
    const f = traceFixture(platform);
    local.ready.networkInspector = f.hello.networkInspector;
    await local.publish();
    const channel = metroChannel(local.destination);
    const plain = local.handle;
    let spoof = true;
    local.handle = async frame => {
      const { command, id } = frame;
      if (command.op === 'networkInspector' && command.action === 'start')
        return { action: 'start', generation: 1, cursor: 0, dropped: 0, traceId: spoof ? randomUUID() : id };
      if (command.op === 'networkInspector' && command.action === 'get') return f.result;
      if (command.op === 'press') {
        assert('ticket' in command);
        const node = f.correlation.nodes[0]!;
        assert(node.kind === 'action');
        node.actionId = command.ticket.actionId;
        return { ...local.results.press, handlerDelivered: 'yes', actionId: node.actionId };
      }
      return plain(frame);
    };
    await channel.status(2000);
    await assert.rejects(channel.call(f.start, 2000), { code: 'BAD_RESPONSE', outcome: 'unknown' });
    spoof = false;
    await channel.call(f.start, 2000);
    await assert.rejects(channel.call(f.get, 2000), { code: 'BAD_RESPONSE' });
    await channel.call({ op: 'press', ref: { ...f.press.ref, runtime: local.binding.runtime } }, 2000);
    assert.deepEqual(await channel.call(f.get, 2000), f.result);
    await channel.call({ op: 'network', mode: 'clear' }, 2000);
    await assert.rejects(channel.call(f.get, 2000), { code: 'BAD_RESPONSE' });
  });
}
