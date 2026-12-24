import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { temp } from './fixture.js';
import { fixture } from './emb-setup-fixture.js';

test('Embedded setup is read-only from a subdirectory with no binding or daemon', t => {
  const { root, file } = fixture(t);
  const home = join(temp(t), '.home');
  const trap = 'require("node:fs").writeFileSync("evaluated", "unsafe"); throw Error("PRIVATE");';
  file('app.config.ts', trap);
  file('metro.config.js', trap);
  file('.agents/skills/rnbox/SKILL.md', 'user guide');
  file('.rnbox/embedded/keep', 'unrelated file');
  const snapshot = () => readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(f => f.isFile()).map(f => [f.parentPath, f.name, readFileSync(join(f.parentPath, f.name))]);
  const before = snapshot();
  function run(...args: string[]) {
    const result = spawnSync(process.execPath, [resolve('bin/rnbox'), 'embedded', ...args, '--json'], {
      cwd: join(root, 'android'), encoding: 'utf8', timeout: 10000,
      env: { ...process.env, RNBOX_HOME: home, RNBOX_CONTEXT: 'obsolete' },
    });
    assert.equal(result.stderr, '');
    assert.notEqual(result.status, 0);
    if (args[0] !== 'verify') assert.equal(existsSync(home), false);
    assert.doesNotMatch(result.stdout, /PRIVATE/);
    return JSON.parse(result.stdout);
  }
  assert.equal(run('doctor').ok, false);
  for (const op of ['plan', 'apply', 'remove']) assert.equal(run(op).code, 'INVALID_OPTIONS');
  for (const args of [['doctor', '--operations', 'PRIVATE'], ['doctor', '--project', '.', '--project', '.'],
    ['doctor', '--json'], ['doctor', '--project', ' '], ['doctor', '--'], ['verify', '--target', 'PRIVATE']])
    assert.equal(run(...args).code, 'INVALID_SETUP_REQUEST');
  assert.equal(run('verify').code, 'CONTEXT_LOST');
  // Common status also probes Hosted, whose socket helper can create an empty run directory.
  if (existsSync(home)) assert(readdirSync(home, { recursive: true }).every(name => name === 'run'));
  assert.deepEqual(snapshot(), before);
});
