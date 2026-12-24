import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { temp } from './fixture.js';
import { localApp } from './embedded-fixture.js';
import { child } from './emb-cli-fixture.js';

test('packed SDK and CLI use the same live Metro target outside the workspace', async t => {
  const root = resolve(import.meta.dirname, '../..');
  const project = temp(t);
  const home = temp(t);
  const previous = process.env;
  process.env = { ...previous, NODE_PATH: '', RNBOX_HOME: home, RNBOX_NO_UPDATE_CHECK: '1' };
  delete process.env.RNBOX_CONTEXT;
  t.after(() => { process.env = previous; });
  const archives = [root, join(root, 'packages/client')].map(cwd => {
    const [pkg] = JSON.parse(execFileSync('npm', [
      'pack', '--offline', '--json', '--ignore-scripts', '--pack-destination', project,
    ], { cwd, encoding: 'utf8' }));
    assert.ok(pkg.files.every((entry: { path: string }) => !/ticket\.json|\.pem$|connection\.json/.test(entry.path)));
    return join(project, pkg.filename);
  });
  writeFileSync(join(project, 'package.json'), '{"private":true,"type":"module"}');
  execFileSync('npm', ['install','--offline','--no-audit','--no-fund','--ignore-scripts',...archives],
    { cwd: project, stdio: 'pipe' });
  const require = createRequire(join(project, 'package.json'));
  const path = join(project, 'node_modules/rnbox');
  const { connect }: typeof import('../src/index.js') = await import(require.resolve('rnbox'));
  const local = await localApp(t, project, 'ios');
  const client = await connect({ project });
  t.after(() => client.close());
  const run = await child(project, [join(path, 'bin/rnbox'), 'react', '--json']);
  assert.equal(run.exit, 0, run.err);
  assert.deepEqual(JSON.parse(run.out).result, await client.react());
  assert.equal((await client.status()).targetId, local.targetId);
  assert.equal(typeof require(join(path, 'src/devtools/dispatcher.cjs')).startDispatcher, 'function');
  assert.equal(typeof require(join(path, 'dist/src/embedded-cli/metro-host.js')).metroHost, 'function');
});
