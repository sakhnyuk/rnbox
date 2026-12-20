import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { listDevices, selectDevice } from '../src/adb.js';
import { checkSdk, doctor } from '../src/doctor.js';

const probes = {
  node: () => '26.13.1', npm: () => '11.20.0',
  java: () => 'openjdk 21', sdk: () => '/sdk', adb: () => 'adb 1.0.41',
  devices: async () => [{ serial: 'phone', state: 'device' }],
};

function manifest(dir: string, data: object) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify(data));
}

function fixture(t: TestContext) {
  const project = mkdtempSync(join(tmpdir(), 'rnbox project-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  manifest(project, { dependencies: { 'react-native': '^0.88.0', react: '19.3.0' } });
  const modules = join(project, 'node_modules');
  const rn = join(modules, 'react-native');
  manifest(rn, { name: 'react-native', version: '0.88.2' });
  manifest(join(modules, 'react'), { name: 'react', version: '19.3.0' });
  manifest(join(modules, 'metro'), { name: 'metro', version: '0.86.0' });
  const plugin = join(rn, 'node_modules/@react-native/community-cli-plugin');
  manifest(plugin, { name: '@react-native/community-cli-plugin', version: '0.88.2', dependencies: { metro: '^0.87.1' } });
  const metro = join(plugin, 'node_modules/metro');
  manifest(metro, { name: 'metro', version: '0.87.3' });
  return { project, rn, metro };
}

test('resolves the Metro copy loaded by the nested RN CLI plugin', async t => {
  const { project, metro } = fixture(t);
  const result = await doctor({ project }, probes);
  assert.equal(result.ok, true);
  assert.deepEqual(result.checks.find(c => c.name === 'metro'), { name: 'metro', value: '0.87.3', ok: true });
  manifest(metro, { name: 'metro', version: '0.87.4' });
  assert.equal((await doctor({ project }, probes)).ok, false);
});

test('rejects incompatible RN even when the declared range allows it', async t => {
  const { project, rn } = fixture(t);
  manifest(rn, { name: 'react-native', version: '0.88.1' });
  const result = await doctor({ project }, probes);
  assert.equal(result.ok, false);
  assert.deepEqual(result.checks.filter(c => !c.ok).map(c => c.name), ['react-native']);
});

test('bad project and missing adb are independent failures', async t => {
  const { project } = fixture(t);
  const result = await doctor({ project: join(project, 'missing') }, {
    ...probes, adb: () => { throw new Error('missing'); },
  });
  assert.deepEqual(result.checks.filter(c => !c.ok).map(c => c.name), ['project', 'adb']);
});

test('device selection rejects ambiguous, offline and missing targets', () => {
  const devices = [{ serial: 'a', state: 'device' }, { serial: 'b', state: 'device' },
    { serial: 'c', state: 'offline' }, { serial: 'd', state: 'unauthorized' }];
  assert.throws(() => selectDevice(devices), /--device/);
  for (const serial of ['c', 'd', 'missing']) assert.throws(() => selectDevice(devices, serial));
  assert.throws(() => selectDevice([]));
  assert.equal(selectDevice(devices, 'b'), 'b');
  assert.equal(selectDevice(devices.slice(1)), 'b');
});

test('reads a fragmented adb reply without running a client command', async t => {
  const server = createServer(socket => {
    socket.once('data', data => {
      assert.equal(data.toString(), '000chost:devices');
      socket.write('OKAY00');
      setImmediate(() => socket.end('09a\tdevice\n'));
    });
  });
  t.after(() => { server.close(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  assert.deepEqual(await listDevices(addr.port), [{ serial: 'a', state: 'device' }]);
});

test('bin runs outside RNBox, with diagnostics on stderr and one JSON response', t => {
  const { project } = fixture(t);
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, '../../bin/rnbox'), ...args], {
    cwd: project, encoding: 'utf8', env: { PATH: '', JAVA_HOME: '/missing' },
  });
  const json = run('doctor', '--json');
  assert.equal(json.status, 1);
  assert.equal(json.stdout.trim().split('\n').length, 1);
  assert.equal(JSON.parse(json.stdout).ok, false);
  assert.match(json.stderr, /adb/);
  const text = run('doctor');
  assert.match(text.stdout, /react-native: 0.88.2/);
  assert.match(text.stderr, /adb/);
  const invalid = run('doctor', '--json', '--unknown');
  assert.equal(invalid.status, 2);
  assert.equal(JSON.parse(invalid.stdout).ok, false);
});

test('Relay requires compile SDK 37.0 and build tools, not target SDK 36', t => {
  const root = fixture(t).project;
  function install(file: string) {
    const path = join(root, file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '');
    return path;
  }
  const oldJar = install('platforms/android-36/android.jar');
  assert.throws(() => checkSdk(root), /android-37/);
  rmSync(oldJar);
  install('platforms/android-37.0/android.jar');
  assert.throws(() => checkSdk(root), /aapt2/);
  install('build-tools/37.0.0/aapt2');
  assert.equal(checkSdk(root), root);
});

test('invalid adb ports reject before connecting', async () => {
  for (const port of [NaN, 0, 65536]) await assert.rejects(listDevices(port), /порт adb/);
});
