import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { bind } from '../src/app/index.js';
import { startListener, stopListener, withListenerStopped } from '../src/embedded-cli/index.js';
import { child, cli, environment, hosted, install } from './emb-cli-fixture.js';

test('independent processes share exactly one listener, close leaves it available', async t => {
  const { root } = environment(t);
  const { item, attach, path, port } = await install(t, root);
  const cwd = join(root, 'node_modules');
  assert.equal((await cli(cwd, ['status'], 1)).code, 'NO_LISTENER');
  const starts = await Promise.all([cli(cwd, ['embedded', 'start']), cli(root, ['embedded', 'start'])]);
  assert.equal(starts.filter(r => r.result.started).length, 1);
  assert.equal(starts[0].result.processId, starts[1].result.processId);
  assert.equal((await cli(cwd, ['status'], 1)).code, 'DISCONNECTED');
  const ws = await attach();
  const status = await cli(cwd, ['status']);
  assert.equal(status.result.targetId, item.installationId);
  const script = `import {connect} from '${new URL('../src/index.js', import.meta.url).href}';
    const app = await connect();
    try {console.log(JSON.stringify(await app.inspect()))} finally {await app.close()}`;
  const ts = await child(root, ['--input-type=module', '-e', script]);
  assert.equal(ts.exit, 0);
  const tree = (await cli(root, ['--test-data', 'inspect'])).result;
  assert.deepEqual(tree, JSON.parse(ts.out));
  assert.equal(tree.connectionId, status.result.connectionId);
  await assert.rejects(stopListener(item, randomUUID()), { code: 'STALE_TARGET' });
  const closed = once(ws, 'close');
  assert((await cli(cwd, ['embedded', 'stop'])).result.stopped);
  await closed;
  assert.equal(existsSync(path), false);
  const server = createServer().listen(port, '127.0.0.1');
  await once(server, 'listening');
  server.close();
  assert.equal((await cli(cwd, ['embedded', 'stop'])).result.stopped, false);
});

test('remove excludes concurrent start and checks the registry again after acquiring the lock', async t => {
  const { root } = environment(t);
  const { item, dir, path } = await install(t, root);
  await startListener(item);
  let attempted: Promise<unknown> | undefined;
  await withListenerStopped(item, async () => {
    assert(!existsSync(path));
    attempted = startListener(item).catch(error => error.code);
    await delay(350);
    assert(!existsSync(path));
    rmSync(dir, { recursive: true });
  });
  assert.equal(await attempted, 'NO_TARGET');
  assert(!existsSync(path));
});

test('listener commands respect an agent binding across platforms and reject stale contexts', async t => {
  const { root } = environment(t);
  const first = await install(t, root);
  const second = await install(t, root, 'ios');
  const start = ['embedded', 'start'];
  assert.equal((await cli(root, start, 1)).code, 'AMBIGUOUS_TARGET');
  process.env.RNBOX_CONTEXT = await bind({ project: root, targetId: first.item.installationId });
  await cli(root, start);
  assert.equal((await cli(root, [...start, '--platform', 'ios'], 1)).code, 'STALE_TARGET');
  process.env.RNBOX_CONTEXT = randomUUID();
  assert.equal((await cli(root, ['embedded', 'stop'], 1)).code, 'CONTEXT_LOST');
  assert(existsSync(first.path) && !existsSync(second.path));
  await cli(root, ['embedded', 'stop', '--target', first.item.installationId]);
});

test('Hosted and Embedded remain independent in the same project and home', async t => {
  const { root, home } = environment(t);
  const { calls } = await hosted(t, home, root);
  const local = await install(t, root);
  await startListener(local.item);
  await local.attach();
  assert.equal((await cli(root, ['status'], 1)).code, 'AMBIGUOUS_TARGET');
  process.env.RNBOX_CONTEXT = await bind({ project: root, session: 'A' });
  const status = (await cli(root, ['status'])).result;
  assert.equal(status.mode, 'hosted');
  assert.equal((await cli(root, ['inspect'])).result.targetId, status.targetId);
  assert.equal((await cli(root, ['inspect', '--target', local.item.installationId])).result.targetId,
    local.item.installationId);
  await stopListener(local.item);
  assert.equal((await cli(root, ['inspect'])).result.targetId, status.targetId);
  assert.deepEqual(calls, ['create', 'inspect', 'inspect']);
  assert.deepEqual(local.calls, [{ op: 'inspect' }]);
});
