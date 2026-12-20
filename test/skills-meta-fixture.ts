import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { key } from '../src/app/registry.js';
import { skill, sourceRoot } from '../src/embedded-setup/changes.js';
import { fixture } from './emb-setup-fixture.js';
import { temp } from './fixture.js';

const url = new URL('../src/embedded-setup/index.js', import.meta.url);
const script = 'import {metaCommand} from ' + JSON.stringify(url.href) +
  ';process.exitCode = await metaCommand(process.argv.slice(1))';
export const metaArgs = ['--input-type=module', '-e', script, '--'];
export const params = ['--platform', 'android', '--operations', 'inspect', '--port', '18764'];

export function setup(t: TestContext) {
  const app = fixture(t);
  const root = realpathSync(app.root);
  const home = temp(t);
  const journal = join(home, 'embedded/setup', key(root) + '.json');
  const path = join(root, skill);
  const env: NodeJS.ProcessEnv = { ...process.env, RNBOX_HOME: home };
  delete env.RNBOX_CONTEXT;
  function run(args: string[], status = 0, inject = '', otherHome = home) {
    const pre = inject ? ['--import', 'data:text/javascript,' + encodeURIComponent(inject)] : [];
    const proc = spawnSync(process.execPath, [...pre, ...args, '--json'], {
      cwd: join(root, 'android'), env: { ...env, RNBOX_HOME: otherHome }, timeout: 15000, encoding: 'utf8',
    });
    assert.equal(proc.stderr, '');
    assert.equal(proc.status, status, 'status ' + proc.status + ' expected ' + status);
    if (status === 23) return;
    assert.equal(proc.stdout.trim().split('\n').length, 1);
    return JSON.parse(proc.stdout);
  }
  function meta(args: string[], status = 0, inject = '', otherHome = home) {
    const data = run([...metaArgs, ...args], status, inject, otherHome);
    if (status === 23) return;
    assert.equal(data.ok, status === 0);
    assert.equal(data.op, 'skills meta');
    assert(!JSON.stringify(data).includes(root) && !JSON.stringify(data).includes(home));
    return data.result ?? data.error;
  }
  function embedded(args: string[], status = 0, inject = '') {
    return run([join(sourceRoot, 'bin/rnbox'), 'embedded', ...args], status, inject);
  }
  const readJournal = () => JSON.parse(readFileSync(journal, 'utf8'));
  return { ...app, root, home, path, journal, readJournal, meta, embedded, env };
}
