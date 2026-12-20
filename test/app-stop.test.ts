import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { bindTarget } from '../src/app/registry.js';
import { socketPath } from '../src/socket.js';
import { project, temp } from './fixture.js';
import { installationFixture } from './embedded-fixture.js';

test('bare stop cannot reach the Hosted daemon from an Embedded or missing context', async t => {
  const home = temp(t);
  const root = project(t);
  const embedded = bindTarget(home, root, { mode: 'embedded', item: installationFixture('android', root) });
  const hosted = bindTarget(home, root, { mode: 'hosted', name: 'A', platform: 'ios',
    address: { hostRunId: 'h', sessionId: 's', generation: 1 } });
  let connections = 0;
  const server = createServer(socket => {
    connections++;
    socket.on('error', () => {});
    socket.once('data', () => socket.end('{"ok":true,"op":"stop"}\n'));
  }).listen(socketPath(home));
  t.after(() => server.close());
  await once(server, 'listening');
  const bin = fileURLToPath(new URL('../../bin/rnbox', import.meta.url));
  function run(context: string | undefined, args: string[], cwd = root) {
    const env = { ...process.env, RNBOX_HOME: home } as NodeJS.ProcessEnv;
    if (context === undefined) delete env.RNBOX_CONTEXT;
    else env.RNBOX_CONTEXT = context;
    return new Promise<{ code: string, ok: boolean }>((resolve, reject) => {
      execFile(process.execPath, [bin, ...args], { env, cwd, timeout: 5000 }, (err, out) => {
        try {
          const result = JSON.parse(out);
          assert.equal(!err, result.ok);
          resolve(result);
        } catch (e) { reject(e); }
      });
    });
  }
  for (const args of [['stop', '--json'], ['--json', 'stop']]) {
    assert.equal((await run(embedded, args)).code, 'EMBEDDED_CONTEXT');
    assert.equal((await run('missing', args)).code, 'CONTEXT_LOST');
    assert.equal((await run(embedded, args, join(root, 'node_modules'))).code, 'EMBEDDED_CONTEXT');
  }
  assert.equal(connections, 0);
  assert((await run(hosted, ['stop', '--json'])).ok);
  assert((await run(undefined, ['stop', '--json'])).ok);
  assert.equal(connections, 2);
});
