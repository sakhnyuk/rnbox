import { cli, environment, hosted, install } from './emb-cli-fixture.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import semver from 'semver';
import { temp } from './fixture.js';
import { readInstalledPackages } from '../src/skills/index.js';
import { updateReport } from '../src/updates/index.js';

function fixture(t: TestContext) {
  const home = temp(t);
  const cache = join(home, 'updates');
  const source = join(home, 'releases.json');
  const sdk = readInstalledPackages()['@rnbox/performance'];
  assert.equal(sdk.state, 'installed');
  writeFileSync(source, JSON.stringify({ schemaVersion: 1, channel: 'stable', packages: [{
    name: '@rnbox/performance', version: semver.inc(sdk.version, 'patch'),
    reason: 'profile-accuracy', clientRange: sdk.clientRange,
  }] }));
  function run(args: string[], expected = 0, env = {}) {
    const r = spawnSync(process.execPath, [resolve('bin/rnbox'), ...args, '--json'], {
      cwd: home, encoding: 'utf8', timeout: 15000,
      env: { PATH: process.env.PATH, RNBOX_HOME: home, RNBOX_UPDATE_SOURCE: source, ...env },
    });
    assert.equal(r.status, expected, args.join(' '));
    assert.equal(r.stderr, '');
    return JSON.parse(r.stdout);
  }
  return { run, cache };
}

test('catalog schedules one check, explicit updates awaits it and recalculates without an app', t => {
  const { run, cache } = fixture(t);
  assert.equal(run(['skills'], 0, { RNBOX_NO_UPDATE_CHECK: '1' }).result.updates.state, 'disabled');
  assert(!existsSync(cache));
  assert.equal(run(['skills']).result.updates.state, 'pending');
  const report = updateReport.parse(run(['updates', '--connected']).result);
  assert.equal(report.state, 'fresh');
  assert.equal(report.bridge, 'unknown');
  assert.equal(report.items[0]?.level, 'recommended');
  assert.equal(report.items[0]?.rebuild, 'no');
  assert.deepEqual(run(['skills']).result.updates, report);
});

test('reading a topic, help, app commands and failed starts never schedule a check', t => {
  const { run, cache } = fixture(t);
  run(['skills', '--help']);
  run(['updates', '--help']);
  run(['skills', 'debug', '--help']);
  for (const args of [
    ['status'], ['inspect'], ['press', '--test-id', 'item'], ['fill', '--test-id', 'item', '--text', 'a'],
    ['wait', '--test-id', 'item'], ['profile', 'read'], ['embedded', 'start'],
  ]) assert.equal(run(args, 1).ok, false);
  assert(!existsSync(cache));
});

test('Hosted start warms the cache without changing the existing response', t => {
  const { run, cache } = fixture(t);
  const started = run(['start']);
  try {
    assert.equal(started.op, 'start');
    assert.equal(started.ok, true);
    assert(!('updates' in started));
    assert(existsSync(cache));
    assert.equal(run(['updates']).result.state, 'fresh');
  } finally { run(['stop']); }
});

for (const mode of ['embedded', 'hosted'] as const) {
  test(mode + ' checks only at entry and reports the protocol only after connection', async t => {
    const { home, root } = environment(t);
    const source = join(home, 'source.json');
    const cache = join(home, 'updates');
    writeFileSync(source, JSON.stringify({ schemaVersion: 1, channel: 'stable', packages: [
      { name: '@rnbox/client', version: '1.0.0', reason: 'maintenance' },
    ] }));
    process.env.RNBOX_UPDATE_SOURCE = source;
    delete process.env.RNBOX_NO_UPDATE_CHECK;
    delete process.env.RNBOX_UPDATE_CHANNEL;
    if (mode === 'embedded') {
      const listener = await install(t, root);
      const started = await cli(root, ['embedded', 'start']);
      assert(started.result.started && !('updates' in started));
      assert(existsSync(cache));
      assert.equal((await cli(root, ['updates', '--connected'])).result.bridge, 'unknown');
      await listener.attach();
    } else {
      await hosted(t, home, root);
      assert(!existsSync(cache));
      const created = await cli(root, ['session', 'create', 'B']);
      assert(created.ok && !('updates' in created));
      assert(existsSync(cache));
      await cli(root, ['session', 'destroy', 'B']);
    }
    assert.equal((await cli(root, ['updates'])).result.bridge, 'unknown');
    const { result } = await cli(root, ['updates', '--connected']);
    assert.equal(result.bridge.mode, mode);
    assert.equal(result.bridge.protocol, mode === 'embedded' ? 5 : 1);
    assert.equal(result.bridge.state, 'compatible');
    process.env.RNBOX_UPDATE_CHANNEL = 'next';
    const before = readdirSync(cache);
    await cli(root, ['inspect']);
    assert.deepEqual(readdirSync(cache), before);
  });
}
