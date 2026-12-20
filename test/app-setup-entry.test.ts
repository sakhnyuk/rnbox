import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixture } from './emb-setup-fixture.js';

test('Embedded planning from a subdirectory needs neither a context nor a daemon', t => {
  const { root } = fixture(t);
  const home = join(root, '.home');
  function run(...args: string[]) {
    const bin = fileURLToPath(new URL('../../bin/rnbox', import.meta.url));
    const result = spawnSync(process.execPath, [bin, 'embedded', ...args, '--json'], {
      cwd: join(root, 'android'), encoding: 'utf8', timeout: 10000,
      env: { ...process.env, RNBOX_HOME: home, RNBOX_CONTEXT: 'obsolete' },
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(result.stderr, '');
    assert.equal(existsSync(home), false);
    return JSON.parse(result.stdout);
  }
  assert.equal(run('doctor').android.input.platform, 'android');
  const plan = run('plan', '--platform', 'ios', '--operations', 'wait,press');
  assert.deepEqual(plan.adapter.policy, { capabilities: ['inspect', 'press'], testData: false });
});
