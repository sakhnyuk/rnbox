import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture } from './emb-setup-fixture.js';

function run(root: string, expected: number, ...args: string[]) {
  const url = new URL('../src/embedded-setup/index.js', import.meta.url);
  const home = join(root, '.private');
  const script = 'import {setupCommand} from ' + JSON.stringify(url.href) +
    ';process.exitCode = await setupCommand(process.argv.slice(1))';
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, '--', ...args, '--json'], {
    cwd: root, env: { ...process.env, RNBOX_HOME: home }, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, expected, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(existsSync(home), false);
  assert.ok(!result.stdout.includes('SECRET_MARKER'));
  return JSON.parse(result.stdout);
}

test('setup commands return one JSON report or plan without creating state', t => {
  const { root, file } = fixture(t);
  assert.equal(run(root, 0, 'doctor').version, 1);
  const args = ['plan', '--platform', 'android', '--operations', 'fill,wait'];
  assert.deepEqual(run(root, 0, ...args).adapter.policy, { capabilities: ['inspect', 'fill'], testData: false });
  assert.equal(run(root, 0, ...args, '--test-data').adapter.policy.testData, true);
  file('metro.config.js', 'throw Error("SECRET_MARKER")');
  assert.deepEqual(run(root, 1, ...args).changes, []);
  assert.equal(run(root, 1, 'doctor').android.operations[0].configuration, 'blocked');
  assert.equal(run(root, 1, 'doctor', '--project', 'SECRET_MARKER').code, 'SETUP_ANALYSIS_FAILED');
});

test('invalid or conflicting setup arguments never invoke an action or choose a platform', t => {
  const { root } = fixture(t);
  for (const args of [
    ['apply'], ['press', '--test-id', 'SECRET_MARKER'], ['doctor', '--test-data'],
    ['plan', '--operations', 'inspect'], ['plan', '--platform', 'web', '--operations', 'inspect'],
    ['plan', '--platform', 'ios', '--platform', 'android', '--operations', 'fill'],
    ['plan', '--platform', 'ios', '--operations', 'press,press'],
    ['plan', '--platform', 'ios', '--operations', 'inspect,SECRET_MARKER'],
    ['plan', '--platform', 'ios', '--operations', 'network', '--token', 'SECRET_MARKER'],
  ]) assert.equal(run(root, 2, ...args).code, 'INVALID_SETUP_REQUEST');
});

test('network profile is explicit, independent of inspect and redacted even in a blocked plan', t => {
  const { root, file } = fixture(t);
  const profile = { name: 'relay', routes: [{
    origin: 'https://internal.example', methods: ['PATCH'], path: '/SECRET_MARKER', query: [],
    request: { headers: [], pointers: ['/important'] }, response: { headers: [], pointers: [] },
  }] };
  file('SECRET_MARKER.json', JSON.stringify(profile));
  const options = ['--network-policy', 'SECRET_MARKER.json'];
  const args = ['plan', '--platform', 'android', '--operations', 'network', '--test-data', ...options];
  const plan = run(root, 0, ...args);
  assert.deepEqual(plan.adapter.policy, { capabilities: ['network'], testData: false });
  assert.equal(plan.networkInspector.bridgeVersion, 3);
  assert.equal(plan.networkInspector.request.pointers, 1);
  assert.equal(plan.networkInspector.response.pointers, 0);
  assert.equal(plan.networkInspector.limits.bodyBytes, 65536);
  assert.doesNotMatch(JSON.stringify(plan), /internal\.example|important|relay/);
  for (const invalid of [['doctor', ...options], [...args, ...options],
    ['plan', '--platform', 'ios', '--operations', 'inspect', ...options]]) {
    assert.equal(run(root, 2, ...invalid).code, 'INVALID_SETUP_REQUEST');
  }
  file('metro.config.js', '');
  const blocked = run(root, 1, ...args);
  assert.equal(blocked.state, 'blocked');
  assert.deepEqual(blocked.networkInspector, plan.networkInspector);
});
