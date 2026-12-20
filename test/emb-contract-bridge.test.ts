import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { hello } from '@rnbox/client/embedded';
import { exampleAction, exampleResults, installationFixture } from './embedded-fixture.js';

const script = readFileSync(new URL('../../experiments/embedded/probe.js', import.meta.url), 'utf8');
function model(platform: 'ios' | 'android', missing = false) {
  const item = installationFixture(platform);
  const data = exampleResults();
  let ready = false;
  const timers = new Map<number, () => Promise<void>>();
  const sockets: Fake[] = [];
  const writes: string[] = [];
  class Fake {
    static OPEN = 1;
    readyState = 1;
    sent: string[] = [];
    onclose!: () => void;
    onmessage!: (e: { data: string }) => Promise<void>;
    constructor() {
      sockets.push(this);
    }
    receive(q: unknown) {
      return this.onmessage({ data: JSON.stringify(q) });
    }
    send(data: string) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
      this.onclose();
    }
  }
  const bridge = {
    ...item,
    version: 2,
    port: 1234,
    runtime: randomUUID(),
    serverToken: 'server',
    token: 'token',
    capabilities: ['inspect', 'press', 'owners', 'fill'],
    async owners(tag: number, id: string) {
      if (!ready) throw new Error('UNSUPPORTED');
      return JSON.stringify({ ok: true, id, result: tag ? data.owners : { owners: [] } });
    },
    async execute(op: string, ref: string, value: string) {
      if (op === 'inspect') return JSON.stringify(data.inspect.nodes);
      if (op === 'owners') return JSON.parse(ref).tag;
      writes.push(value);
      return JSON.stringify(exampleAction);
    },
  };
  const context = createContext({
    WebSocket: Fake,
    __RNBoxDevTools: {},
    __REACT_DEVTOOLS_GLOBAL_HOOK__: { onCommitFiberRoot() {} },
    require: () => ({
      NativeModules: missing ? {} : { RNBoxDevToolsBridge: bridge },
      AppState: { currentState: 'active' },
      Platform: { OS: platform },
    }),
    setTimeout: (fn: () => Promise<void>, ms: number) => {
      timers.set(ms, fn);
      return ms;
    },
    clearTimeout: (ms: number) => timers.delete(ms),
  });
  const run = () => runInContext('(function(){' + script + '})()', context);
  run();
  run();
  return {
    context,
    sockets,
    bridge,
    timers,
    writes,
    data,
    enable: () => {
      ready = true;
    },
  };
}

for (const platform of ['android', 'ios'] as const)
  test('bridge ' + platform + ' probes readiness and handles a late hook', async () => {
    assert.equal(model(platform, true).sockets.length, 0);
    const { sockets, bridge, timers, writes, data, enable } = model(platform);
    assert.equal(sockets.length, 1);
    await sockets[0]!.receive({ version: 2, serverToken: 'wrong' });
    assert.deepEqual(sockets[0]!.sent, []);
    await timers.get(1000)!();
    const auth = { version: 2, serverToken: bridge.serverToken };
    await sockets[1]!.receive(auth);
    assert(!hello.parse(JSON.parse(sockets[1]!.sent[0]!)).capabilities.includes('owners'));
    enable();
    await timers.get(1500)!();
    await timers.get(1000)!();
    const peer = sockets[2]!;
    await peer.receive(auth);
    assert(hello.parse(JSON.parse(peer.sent[0]!)).capabilities.includes('owners'));
    const { root, element, tag } = data.inspect.nodes[0]!;
    const ref = { root, element, tag, runtime: bridge.runtime, testID: 'title' };
    const call = async (command: unknown) => {
      const id = randomUUID();
      await peer.receive({ id, command, timeoutMs: 1000 });
      const reply = JSON.parse(peer.sent.at(-1)!);
      assert.equal(reply.id, id);
      return reply;
    };
    assert.equal((await call({ op: 'owners', ref })).result.owners[0].tag, 8);
    assert.equal((await call({ op: 'fill', ref: { ...ref, tag: 0 }, value: 'x' })).code, 'INVALID_REQUEST');
    assert.equal((await call({ op: 'fill', ref, value: 'ok' })).result.nativeConfirmed, 'yes');
    assert.deepEqual(writes, ['ok']);
  });

test('bridge rechecks sources even when every operation was available', async () => {
  const { context, sockets, bridge, timers, enable } = model('ios');
  enable();
  context.__RNBoxEmbeddedHandlers = { ready: () => true, disconnect: () => {}, dispatch: () => {} };
  const auth = { version: 2, serverToken: bridge.serverToken };
  await sockets[0]!.receive(auth);
  assert.deepEqual(hello.parse(JSON.parse(sockets[0]!.sent[0]!)).capabilities, bridge.policy.capabilities);
  delete context.__REACT_DEVTOOLS_GLOBAL_HOOK__;
  delete context.__RNBoxEmbeddedHandlers;
  await timers.get(1500)!();
  await timers.get(1000)!();
  await sockets[1]!.receive(auth);
  const next = hello.parse(JSON.parse(sockets[1]!.sent[0]!));
  assert.deepEqual(next.capabilities, ['inspect', 'press', 'fill']);
});

test('runtime.cjs handles the empty owners probe with and without a React hook', async () => {
  const { fixture } = await import('./devtools-fixture.js');
  for (const noHook of [false, true]) {
    const { send } = fixture({ noHook });
    const reply = send({ op: 'owners', id: 'ready', tags: [] });
    assert.equal(reply.id, 'ready');
    assert.equal(reply.ok, !noHook);
    if (reply.ok) assert.deepEqual(reply.result.owners, []);
    else assert.equal(reply.code, 'UNSUPPORTED');
  }
});

test('probe strips text and rejects non-metadata responses before the socket', async () => {
  const { context, sockets, bridge, data } = model('android');
  const marker = 'private-sentinel';
  bridge.policy.testData = false;
  data.inspect.nodes[0]!.value = marker;
  context.__RNBoxEmbeddedHandlers = {
    ready: () => true,
    dispatch: () => ({ ...data.network, requests: [{ url: marker }] }),
  };
  const peer = sockets[0]!;
  await peer.receive({ version: 2, serverToken: bridge.serverToken });
  for (const op of ['inspect', 'network']) {
    await peer.receive({
      id: randomUUID(),
      timeoutMs: 1000,
      command: op === 'network' ? { op, mode: 'read' } : { op },
    });
    assert(!peer.sent.at(-1)!.includes(marker));
  }
});
