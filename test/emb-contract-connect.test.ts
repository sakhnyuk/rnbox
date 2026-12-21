import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { chmodSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { AppError, type Installation } from '@rnbox/client';
import { ipcRequest, type Channel } from '@rnbox/client/embedded';
import { bind, connect, status } from '../src/app/index.js';
import { embeddedSocket, installations, projectRoot } from '../src/app/registry.js';
import { Client } from '../src/client.js';
import { hostCommandSchema } from '../src/protocol.js';
import { project, temp } from './fixture.js';
import { exampleResults, embeddedFixture, installationFixture, profileWindow } from './embedded-fixture.js';

function environment(t: TestContext) {
  const home = temp(t);
  const old = { ...process.env };
  process.env.RNBOX_HOME = home;
  delete process.env.RNBOX_CONTEXT;
  t.after(() => {
    process.env = old;
  });
  return home;
}
function register(home: string, item: Installation) {
  const dir = join(home, 'embedded', 'installations', item.installationId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'installation.json');
  writeFileSync(file, JSON.stringify(item), { mode: 0o600 });
  return file;
}
async function proxy(t: TestContext, home: string, item: Installation, listener: Channel) {
  const processId = randomUUID();
  const { installationId, platform } = item;
  const socketPath = embeddedSocket(item, home);
  let drop = false;
  const server = createServer((socket) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.on('data', async (chunk) => {
      buffer += chunk;
      if (!buffer.endsWith('\n')) return;
      const q = ipcRequest.parse(JSON.parse(buffer));
      assert.equal(q.installationId, installationId);
      assert.equal(q.platform, platform);
      const ms = q.deadline - Date.now();
      try {
        const peer = await listener.status(ms);
        if (q.op === 'status') {
          socket.end(
            JSON.stringify({ id: q.id, ok: true, result: { version: 5, processId, installationId, platform, peer } }) +
              '\n',
          );
          return;
        }
        assert.equal(q.op, 'call');
        if (peer.connectionId !== q.connectionId || peer.runtime !== q.runtime) throw new AppError('DISCONNECTED');
        const result = await listener.call(peer, q.command, ms);
        if (drop && q.command.op === 'fill') socket.destroy();
        else socket.end(JSON.stringify({ id: q.id, ok: true, result }) + '\n');
      } catch (e) {
        assert(e instanceof AppError);
        socket.end(JSON.stringify({ id: q.id, ok: false, code: e.code, outcome: e.outcome }) + '\n');
      }
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return () => {
    drop = true;
  };
}
async function embedded(t: TestContext, home: string, root: string) {
  const item = installationFixture('ios', root);
  register(home, item);
  const fixture = await embeddedFixture(t, item);
  const drop = await proxy(t, home, item, fixture.listener);
  const writes: string[] = [];
  const results = exampleResults();
  async function attach(runtime: string = randomUUID()) {
    const peer = await fixture.attach({ runtime });
    peer.socket.on('message', (data) => {
      const { id, command: q } = JSON.parse(data.toString());
      if (q.op === 'fill') writes.push(q.value);
      peer.reply(id, results[q.op as keyof typeof results]);
    });
    return peer;
  }
  const peer = await attach();
  await fixture.ready();
  return { peer, attach, ready: fixture.ready, drop, writes, item };
}
test('an existing app client rejects a redirected Unix socket before sending a request', async (t) => {
  const home = environment(t);
  const root = project(t);
  const item = installationFixture('ios', root);
  register(home, item);
  const path = embeddedSocket(item, home);
  const app = await connect({ project: root });
  t.after(() => app.close());
  await assert.rejects(app.status(), { code: 'NO_LISTENER' });
  let received = false;
  const server = createServer(socket => {
    received = true;
    socket.destroy();
  });
  const other = join(dirname(path), randomUUID());
  server.listen(other);
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  symlinkSync(other, path);
  await assert.rejects(app.status(), { code: 'UNSAFE_STATE', outcome: 'rejected' });
  assert.equal(received, false);
});

async function daemon(t: TestContext, home: string, root: string) {
  const client = new Client(home);
  const owned = await client.startOwned();
  const url = new URL(owned.started.connectUrl);
  const socket = new WebSocket('ws://127.0.0.1:' + url.searchParams.get('port') + '/host', {
    headers: { authorization: 'Bearer ' + url.searchParams.get('token') },
  });
  t.after(async () => {
    socket.terminate();
    await owned.terminate();
  });
  await once(socket, 'open');
  const capabilities = [
    'create',
    'reset',
    'destroy',
    'inspect',
    'press',
    'fill',
    'show',
    'hide',
    'diagnostics',
    'network',
    'profile',
  ];
  socket.send(
    JSON.stringify({ version: 1, platform: 'android', hostRunId: 'host', capabilities, sharedResources: [] }),
  );
  const writes: string[] = [];
  const data = exampleResults();
  socket.on('message', (frame) => {
    const { request: q } = hostCommandSchema.parse(JSON.parse(frame.toString()));
    const { hostRunId, requestId, sessionId, generation, op } = q;
    const reply = { version: 1, hostRunId, requestId, sessionId, generation, op, ok: true };
    if (q.op === 'fill') writes.push(q.text);
    const result =
      q.op === 'inspect'
        ? {
            tree: {
              revision: 1,
              source: 'native',
              nodes: [
                { role: 'input', testID: 'title', elementId: 'one', visibility: 'hidden', value: '', text: 'label' },
                { role: 'input', testID: 'pin', elementId: 'two', visibility: 'hidden', secure: true },
              ],
            },
          }
        : q.op === 'reset'
          ? { nextGeneration: generation + 1 }
          : q.op === 'fill' || q.op === 'press'
            ? { action: data.fill }
            : q.op === 'network'
              ? { network: data.network }
              : q.op === 'profile'
                ? {
                    profile: {
                      source: 'react',
                      timing: true,
                      commits: 0,
                      inclusiveMs: 0,
                      dropped: 0,
                      omitted: 0,
                      scanMs: 0,
                      top: [],
                      active: q.mode === 'start',
                    },
                  }
                : {};
    socket.send(JSON.stringify({ ...reply, ...result }));
  });
  for (let i = 0; i < 100; i++) {
    const result = await client.request({ op: 'list' });
    if (result.ok && result.op === 'list' && result.host) break;
    await sleep(10);
  }
  const create = async () => assert((await client.request({ op: 'create', name: 'A', project: root })).ok);
  await create();
  return { client, writes, create };
}

test('real daemon and Unix owner share contexts across processes without cross-target writes', async (t) => {
  const home = environment(t),
    root = project(t);
  const hosted = await daemon(t, home, root);
  const local = await embedded(t, home, root);
  const projectPath = join(root, 'src');
  mkdirSync(projectPath);
  const options = { project: projectPath };
  await assert.rejects(connect(options), { code: 'AMBIGUOUS_TARGET' });
  const address = [{ session: 'A' }, { targetId: local.item.installationId }];
  const contexts: string[] = [];
  for (const selector of address)
    for (const testData of [undefined, false, true]) {
      const contextId = await bind({ ...options, ...selector, ...(testData !== undefined && { testData }) });
      if (testData) contexts.push(contextId);
      for (const choice of [{}, selector])
        for (const flag of [undefined, false, true]) {
          const app = await connect({
            ...options,
            contextId,
            ...choice,
            ...(flag !== undefined && { testData: flag }),
          });
          const allowed = (testData ?? 'targetId' in selector) && flag !== false;
          assert.equal((await app.status()).testData, allowed);
          assert.equal((await app.inspect()).nodes[0]?.value, allowed ? '' : undefined);
          await app.close();
        }
    }
  const [a, b] = contexts;
  assert(a && b);
  const script = `import {connect} from '${new URL('../src/app/index.js', import.meta.url).href}';
    const app=await connect();
    await app.fill({testID:'title'},process.argv[1]); await app.close();`;
  for (const [contextId, value] of [
    [a, 'host'],
    [b, 'local'],
  ] as const) {
    await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, value], {
      cwd: projectPath,
      env: { ...process.env, RNBOX_CONTEXT: contextId },
    });
  }
  process.env.RNBOX_CONTEXT = a;
  const app = await connect(options);
  process.env.RNBOX_CONTEXT = b;
  const other = await connect(options);
  await app.fill({ testID: 'title' }, 'pinned');
  await assert.rejects(app.fill({ testID: 'pin' }, 'never'), { code: 'SECURE' });
  await assert.rejects(app.owners({ testID: 'title' }), { code: 'UNSUPPORTED' });
  assert.equal((await app.network()).source, 'xhr');
  assert((await app.profile('start')).active);
  const rival = await bind({ ...options, session: 'A' });
  const stop = `import {connect} from '${new URL('../src/index.js', import.meta.url).href}';
    const app=await connect();
    try { console.log((await app.profile('stop')).active); }
    catch (error) { console.log(error.code); }
    finally { await app.close(); }`;
  for (const [contextId, expected] of [[rival, 'SESSION_BUSY'], [a, 'false']] as const) {
    const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', stop], {
      cwd: projectPath,
      env: { ...process.env, RNBOX_CONTEXT: contextId },
    });
    assert.equal(result.stdout.trim(), expected);
  }
  await assert.rejects(app.profile('stop'), { code: 'NOT_FOUND' });
  assert.equal((await app.logs()).hasMore, false);
  const ref = (await app.inspect()).nodes[0]!.ref;
  await assert.rejects(other.press(ref), { code: 'STALE_REF' });
  const before = await other.status();
  const old = (await other.inspect()).nodes[0]!.ref;
  const waiting = assert.rejects(
    other.waitFor(() => false, { timeoutMs: 2000 }),
    { code: 'DISCONNECTED' },
  );
  await once(local.peer.socket, 'message');
  await sleep(10);
  local.peer.socket.terminate();
  await once(local.peer.socket, 'close');
  await local.attach(before.runtime);
  await local.ready(before.connectionId);
  await waiting;
  await assert.rejects(other.press(old), { code: 'STALE_REF' });
  local.drop();
  await assert.rejects(other.fill({ testID: 'title' }, 'once'), { code: 'DISCONNECTED', outcome: 'unknown' });
  assert.deepEqual(local.writes, ['local', 'once']);
  await other.close();
  assert((await hosted.client.request({ op: 'reset', target: 'A' })).ok);
  await assert.rejects(app.press(ref), { code: 'STALE_TARGET' });
  assert((await hosted.client.request({ op: 'destroy', target: 'A' })).ok);
  await hosted.create();
  await assert.rejects(connect({ ...options, contextId: a }), { code: 'STALE_TARGET' });
  assert.deepEqual(hosted.writes, ['host', 'pinned']);
  await app.close();
  delete process.env.RNBOX_CONTEXT;
  await assert.rejects(connect(options), { code: 'CONTEXT_REQUIRED' });
  assert.equal((await status({ ...options, session: 'A' })).connected, true);
});

test('private registry, real project and worktree boundaries', async (t) => {
  const home = environment(t),
    root = project(t);
  const first = installationFixture('android', root);
  const file = register(home, first);
  const other = project(t);
  register(home, installationFixture('android', other));
  const alias = join(root, 'alias');
  symlinkSync(other, alias);
  assert.equal(projectRoot(alias), other);
  const contextId = await bind({ project: root, targetId: first.installationId });
  await assert.rejects(connect({ project: alias, contextId }), { code: 'CONTEXT_LOST' });
  const nested = join(root, 'nested');
  mkdirSync(nested);
  writeFileSync(join(nested, '.git'), 'gitdir: nested');
  await assert.rejects(connect({ project: nested }), { code: 'NO_PROJECT' });
  chmodSync(file, 0o644);
  assert.throws(() => installations(home), { code: 'UNSAFE_STATE' });
  chmodSync(file, 0o600);
  renameSync(file, join(dirname(file), 'old'));
  symlinkSync('old', file);
  assert.throws(() => installations(home), { code: 'UNSAFE_STATE' });
});

test('unknown selector options never silently select the only project target', async (t) => {
  const home = environment(t),
    root = project(t);
  register(home, installationFixture('ios', root));
  await assert.rejects(connect({ project: root, ...{ targetID: 'typo' } }), { code: 'INVALID_OPTIONS' });
});

test('a moved project does not inherit a context', async (t) => {
  const home = environment(t),
    root = project(t);
  const item = installationFixture('android', root);
  register(home, item);
  const contextId = await bind({ project: root, targetId: item.installationId });
  const moved = join(temp(t), 'moved');
  renameSync(root, moved);
  register(home, installationFixture('android', moved));
  await assert.rejects(connect({ project: moved, contextId }), { code: 'CONTEXT_LOST' });
});

test('probe, WS and IPC deliver the full profile and preserve STALE_CURSOR', async (t) => {
  const home = environment(t),
    root = project(t);
  const item = installationFixture('android', root);
  item.policy = { testData: false, capabilities: ['profile', 'logs', 'errors'] };
  register(home, item);
  const { connection, listener, ready } = await embeddedFixture(t, item);
  await proxy(t, home, item, listener);
  const runtime = randomUUID();
  const full = profileWindow();
  let result: unknown = full;
  const frames: string[] = [];
  class ProbeSocket extends WebSocket {
    constructor(uri: string, _protocol: null, options: { headers: Record<string, string> }) {
      super(uri, options);
      const send = this.send.bind(this);
      this.send = (frame: string) => {
        frames.push(frame);
        send(frame);
      };
    }
  }
  const bridge = { ...item, ...connection, version: 5, runtime, capabilities: [] };
  const handlers = {
    ready: () => true,
    disconnect: () => {},
    dispatch(q: { op: string; historyId?: string; since?: number }) {
      if (q.op === 'profile') return result;
      if ((q.historyId && q.historyId !== runtime) || (q.since ?? 0) > 12)
        throw Object.assign(new Error('private-sentinel'), { code: 'STALE_CURSOR' });
      return { historyId: runtime, events: [], nextCursor: 12, lost: 0, hasMore: false };
    },
  };
  const code = readFileSync(new URL('../../experiments/embedded/probe.js', import.meta.url), 'utf8');
  runInNewContext(code, {
    WebSocket: ProbeSocket,
    __RNBoxEmbeddedHandlers: handlers,
    require: () => ({ NativeModules: { RNBoxDevToolsBridge: bridge }, Platform: { OS: item.platform } }),
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  await ready();
  const app = await connect({ project: root });
  t.after(() => app.close());
  for (const query of [{ historyId: randomUUID() }, { since: 13 }]) {
    await assert.rejects(app.logs(query), { code: 'STALE_CURSOR', outcome: 'rejected' });
    await assert.rejects(app.errors(query), { code: 'STALE_CURSOR', outcome: 'rejected' });
  }
  assert.equal((await app.logs({ historyId: runtime, since: 12 })).nextCursor, 12);
  full.active = true;
  assert((await app.profile('start')).active);
  assert.deepEqual(await app.profile('read'), full);
  assert(Buffer.byteLength(frames.at(-1)!) < 1024 * 1024);
  for (const extra of [
    { args: ['private-sentinel'] },
    { value: 42 },
    { source: '/private-sentinel' },
    { source: { file: '/private-sentinel', line: 1, column: 1 } },
  ]) {
    result = { ...exampleResults().profile, dispatches: [{ ...full.dispatches[0], ...extra }] };
    await assert.rejects(app.profile('read'), { code: 'BAD_RESPONSE', outcome: 'rejected' });
    assert.equal(JSON.parse(frames.at(-1)!).ok, false);
  }
  assert(!frames.some((frame) => frame.includes('private-sentinel')));
  // Below the UTF-16 length limit but above the transport's byte budget.
  const wide = profileWindow();
  for (const s of wide.samples) for (const c of s.components) c.name = '界'.repeat(80);
  assert(JSON.stringify(wide).length < 1024 * 1024);
  assert(Buffer.byteLength(JSON.stringify(wide)) > 1024 * 1024);
  result = wide;
  await assert.rejects(app.profile('read'), { code: 'BAD_RESPONSE' });
  assert(frames.every((frame) => Buffer.byteLength(frame) < 1024 * 1024));
  result = exampleResults().profile;
  assert.deepEqual(await app.profile('read'), result);
});
