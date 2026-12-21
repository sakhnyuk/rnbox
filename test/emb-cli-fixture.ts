import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { request, type Command } from '@rnbox/client/embedded';
import { embeddedSocket } from '../src/app/registry.js';
import { stopListener } from '../src/embedded-cli/index.js';
import { exampleResults, installationFixture } from './embedded-fixture.js';
import { project, temp } from './fixture.js';

const cleanups = new WeakMap<TestContext, (() => Promise<void>)[]>();
export function environment(t: TestContext) {
  const cleanup: (() => Promise<void>)[] = [];
  t.after(async () => { for (const fn of cleanup) await fn(); });
  cleanups.set(t, cleanup);
  const home = temp(t);
  const previous = process.env;
  process.env = { ...previous, RNBOX_HOME: home };
  delete process.env.RNBOX_CONTEXT;
  t.after(() => { process.env = previous; });
  return { root: project(t), home };
}

export const bin = fileURLToPath(new URL('../../bin/rnbox', import.meta.url));
export async function child(cwd: string, args: string[], input = '') {
  const proc = spawn(process.execPath, args, { cwd, timeout: 12000, env: { ...process.env } });
  let out = '', err = '';
  proc.stdout.setEncoding('utf8').on('data', chunk => out += chunk);
  proc.stderr.setEncoding('utf8').on('data', chunk => err += chunk);
  proc.stdin.on('error', () => {});
  proc.stdin.end(input);
  const [exit, signal] = await once(proc, 'close');
  assert.equal(signal, null);
  return { out, err, exit };
}
export async function cli(cwd: string, args: string[], exit = 0, input = '') {
  const run = await child(cwd, [bin, ...args, '--json'], input);
  assert.equal(run.exit, exit, run.out.startsWith('{') ? JSON.parse(run.out).code : 'CLI failed');
  assert.equal(run.err.length, 0);
  assert.equal(run.out.trimEnd().split('\n').length, 1);
  return JSON.parse(run.out);
}

export async function install(t: TestContext, root: string, platform: 'ios' | 'android' = 'android') {
  const local = createServer().listen(0, '127.0.0.1');
  await once(local, 'listening');
  const address = local.address();
  assert(address && typeof address === 'object');
  await new Promise<void>(done => local.close(() => done()));
  const item = installationFixture(platform, root);
  const dir = join(process.env.RNBOX_HOME!, 'embedded', 'installations', item.installationId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const port = address.port;
  const connection = { port, token: randomBytes(32).toString('hex'), serverToken: randomBytes(32).toString('hex') };
  writeFileSync(join(dir, 'installation.json'), JSON.stringify(item), { mode: 0o600 });
  writeFileSync(join(dir, 'connection.json'), JSON.stringify(connection), { mode: 0o600 });
  const path = embeddedSocket(item);
  cleanups.get(t)!.push(async () => {
    await stopListener(item).catch(e => { if (e.code !== 'NO_TARGET') throw e; });
  });
  const results = exampleResults();
  const calls: Command[] = [];
  async function attach(runtime: string = randomUUID(), capabilities = item.policy.capabilities) {
    const socket = new WebSocket('ws://127.0.0.1:' + port + '/embedded', {
      headers: { authorization: 'Bearer ' + connection.token, origin: 'rnbox://embedded' },
    });
    t.after(() => socket.terminate());
    const [first] = await once(socket, 'message');
    assert(JSON.parse(first.toString()).serverToken === connection.serverToken);
    socket.send(JSON.stringify({ version: 5, installationId: item.installationId, platform, runtime,
      policy: item.policy, capabilities, unavailable: [] }));
    socket.on('message', data => {
      const { id, command } = request.parse(JSON.parse(data.toString()));
      assert(command.op !== 'networkInspector');
      calls.push(command);
      if (command.op === 'fill') results.inspect.nodes[0]!.value = command.value;
      if (command.op === 'profile') results.profile.active = command.mode !== 'stop';
      socket.send(JSON.stringify({ id, ok: true, result: results[command.op] }));
    });
    return socket;
  }
  return { item, dir, port, path, attach, results, calls };
}

// Exercise the real daemon and project worker with a fixture on the host side of WS.
export async function hosted(t: TestContext, home: string, root: string, name = 'A') {
  const { Client } = await import('../src/client.js');
  const { hostCommandFor } = await import('../src/protocol.js');
  const client = new Client(home);
  const owned = await client.startOwned();
  const url = new URL(owned.started.connectUrl);
  const ws = new WebSocket('ws://127.0.0.1:' + url.searchParams.get('port') + '/host', {
    headers: { authorization: 'Bearer ' + url.searchParams.get('token') },
  });
  cleanups.get(t)!.push(async () => { ws.terminate(); await owned.terminate(); });
  await once(ws, 'open');
  const results = exampleResults();
  const calls: string[] = [];
  const capabilities = ['create', 'reset', 'destroy', 'inspect', 'press', 'fill', 'react', 'diagnostics', 'network', 'profile'];
  ws.send(JSON.stringify({ version: 1, platform: 'ios', hostRunId: 'host', capabilities, sharedResources: [] }));
  ws.on('message', data => {
    const { request: q } = hostCommandFor('ios').parse(JSON.parse(data.toString()));
    const { hostRunId, requestId, sessionId, generation, op } = q;
    calls.push(op);
    const reply = { version: 1, hostRunId, requestId, sessionId, generation, op, ok: true };
    if (q.op === 'fill') results.inspect.nodes[0]!.value = q.text;
    const result = q.op === 'inspect' ? { tree: { revision: 1, source: 'native', nodes: [
      { elementId: 'e', role: 'input', testID: 'title', value: results.inspect.nodes[0]!.value, visibility: 'hidden',
        ...(q.react && { react: { components: results.owners.owners[0]!.components } }) },
    ] } } : q.op === 'fill' || q.op === 'press' ? { action: results.fill }
      : q.op === 'react' ? { react: results.react }
      : q.op === 'network' ? { network: results.network }
      : q.op === 'profile' ? { profile: { source: 'react', timing: true, commits: 0, inclusiveMs: 0,
        dropped: 0, omitted: 0, scanMs: 0, top: [], active: q.mode !== 'stop' } }
      : q.op === 'reset' ? { nextGeneration: q.generation + 1 } : {};
    ws.send(JSON.stringify({ ...reply, ...result }));
  });
  for (let i = 0; i < 100; i++) {
    const info = await client.request({ op: 'list' });
    if (info.ok && info.op === 'list' && info.host) break;
    await new Promise(done => setTimeout(done, 10));
  }
  assert((await client.request({ op: 'create', name, project: root })).ok);
  return { client, calls, results };
}
