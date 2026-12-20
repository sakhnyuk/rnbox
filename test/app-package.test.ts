import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { temp } from './fixture.js';

test('an external Node project can import both application and Hosted clients from rnbox', t => {
  const project = temp(t);
  const home = temp(t);
  mkdirSync(join(project, 'node_modules'));
  symlinkSync(fileURLToPath(new URL('../../', import.meta.url)), join(project, 'node_modules/rnbox'), 'dir');
  writeFileSync(join(project, 'package.json'), '{"type":"module"}');
  writeFileSync(join(project, 'check.ts'), `
    import assert from 'node:assert/strict';
    import { Client, connect, status, AppError, type AppClient } from 'rnbox';
    assert.equal(typeof new Client().request, 'function');
    const state = await status();
    assert.equal(state.connected, false);
    assert('code' in state && state.code === 'NO_TARGET');
    const pending: Promise<AppClient> = connect();
    await assert.rejects(pending, e => e instanceof AppError && e.code === 'NO_TARGET');
  `);
  const env: NodeJS.ProcessEnv = { ...process.env, RNBOX_HOME: home };
  delete env.RNBOX_CONTEXT;
  execFileSync(process.execPath, ['check.ts'], { cwd: project, env, stdio: 'pipe' });
});
