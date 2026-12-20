import { androidProject } from './android-project.js';
import { mockAdb } from './diagnostics-android-fixture.js';
import { DiagnosticError } from '../src/build/diagnostics.js';
import type { Check } from '../src/build/types.js';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { androidAdapter } from '../src/build/android.js';
import { fixtureProject, fixtureRun } from './build-fixture.js';
import { temp } from './fixture.js';

function environment(t: TestContext) {
  const root = temp(t);
  const file = (path: string, contents = '') => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  };
  androidProject(root);
  for (const path of ['platforms/android-37.0/android.jar', 'build-tools/37.0.0/aapt2', 'ndk/27.1.12297006/ndk-build']) {
    file(path);
    file(dirname(path) + '/source.properties');
  }
  file('build-tools/37.0.0/aapt');
  file('emulator/emulator');
  const env: NodeJS.ProcessEnv = { ANDROID_HOME: root, JAVA_HOME: root, GRADLE_USER_HOME: root };
  const { run, calls } = fixtureRun(async (command, args) => {
    if (args[0] === '--version') return { stdout: 'openjdk 21.0.5\nsecret', stderr: '' };
    if (args[0] === 'version') return { stdout: 'Android Debug Bridge version 1.0.41\nsecret', stderr: '' };
    if (args[0] === '-list-avds') return { stdout: 'secret\n', stderr: '' };
    throw new Error('secret ' + command);
  });
  const ctx = { env, run, project: fixtureProject(root, 'android', 'plain'), templateDir: root };
  return { ctx, file, calls };
}

test('installation and launch reject without exposing subprocess output or link, and never retry', async t => {
  const { ctx } = environment(t);
  const connectUrl = 'rnbox://connect?port=1234&token=' + 'b'.repeat(64);
  for (const failAt of ['install', 'shell']) {
    const { run, calls } = fixtureRun(async (_, args) => {
      if (args[2] === failAt) throw new Error('secret ' + connectUrl);
      return { stdout: 'Success', stderr: '' };
    });
    await assert.rejects(androidAdapter.installAndConnect({
      ...ctx, run, connectUrl, device: 'emulator-5554', artifact: '/private/app.apk',
    }), (error: Error) => !/secret|token|private/.test(error.message));
    if (failAt === 'shell') assert.ok(calls[2]!.args.includes('rm'));
    assert.equal(calls.length, failAt === 'install' ? 1 : 3);
  }
});

test('android fingerprint rejects custom dependencies without quoting their source', async t => {
  const { ctx, file } = environment(t);
  file('android/app/build.gradle', 'react { autolinkLibrariesWithApp() }\nimplementation "secret"');
  await assert.rejects(androidAdapter.fingerprint(ctx), (error: Error) => !error.message.includes('secret'));
});

function issues(checks: Check[]) {
  assert.doesNotMatch(JSON.stringify(checks), /secret/);
  return checks.flatMap(c => c.ok ? [] : [c.issue?.code]);
}

test('preflight classifies device state before build, and rechecks only the original serial', async t => {
  const { ctx, calls } = environment(t);
  let devices = 'secret\tdevice\n';
  let abi = 'arm64-v8a';
  const port = await mockAdb(t, (request, socket) => {
    if (request === 'host:devices') socket.end('OKAY' + devices.length.toString(16).padStart(4, '0') + devices);
    else if (request === 'host:transport:emulator-5554') socket.write('OKAY');
    else if (request === 'shell:getprop ro.product.cpu.abi') socket.end('OKAY' + abi + '\n');
    else assert.fail('unexpected adb request');
  });
  ctx.env.ANDROID_ADB_SERVER_PORT = String(port);
  const preflight = (serial?: string) => androidAdapter.preflight!(ctx, serial);
  const serial = 'emulator-5554';
  assert.deepEqual(issues(await preflight()), ['DEVICE_STOPPED']);
  assert.deepEqual(issues(await preflight('secret')), ['DEVICE_INVALID']);
  assert.deepEqual(issues(await preflight(serial)), ['DEVICE_NOT_FOUND']);
  for (const [state, code] of [['offline', 'DEVICE_OFFLINE'], ['unauthorized', 'DEVICE_UNAUTHORIZED'],
    ['unknown', 'DEVICE_UNAVAILABLE']] as const) {
    devices = serial + '\t' + state + '\n';
    assert.deepEqual(issues(await preflight()), [code]);
    devices += 'emulator-5556\tdevice\n';
    assert.deepEqual(issues(await preflight(serial)), [code]);
    assert.deepEqual(issues([await androidAdapter.probeDevice!(ctx, serial)]), [code]);
  }
  devices = 'emulator-5554\tdevice\nemulator-5556\tdevice\n';
  const ambiguous = await preflight();
  assert.deepEqual(issues(ambiguous), ['DEVICE_AMBIGUOUS']);
  assert.deepEqual(ambiguous.flatMap(c => c.ok ? [] : c.issue?.candidates), [serial, 'emulator-5556']);
  assert.deepEqual(issues(await preflight(serial)), []);
  abi = 'x86_64';
  assert.deepEqual(issues(await preflight(serial)), ['DEVICE_ABI']);
  devices = 'emulator-5556\tdevice\n';
  assert.deepEqual(issues([await androidAdapter.probeDevice!(ctx, serial)]), ['DEVICE_NOT_FOUND']);
  devices = 'emulator-5554\tdevice\n';
  abi = 'arm64-v8a';
  assert.deepEqual(await androidAdapter.probeDevice!(ctx, serial), { name: 'device', ok: true, value: serial });
  assert.deepEqual(issues(await androidAdapter.doctor(ctx)), []);
  assert.ok(calls.every(call => ['-list-avds', 'version', '--version'].includes(call.args[0]!)));
});

test('tool failures and missing, stopped and unlistable AVDs are independent and safe', async t => {
  const { ctx } = environment(t);
  ctx.env.ANDROID_ADB_SERVER_PORT = String(await mockAdb(t, (_, socket) => socket.end('OKAY0000')));
  const original = ctx.run;
  ctx.run = async (file, args, options) => args[0] === '-list-avds' ? { stdout: '', stderr: '' } : original(file, args, options);
  assert.deepEqual(issues(await androidAdapter.preflight!(ctx)), ['NO_AVD']);
  ctx.run = async () => { throw new Error('secret'); };
  assert.deepEqual(issues(await androidAdapter.preflight!(ctx)), ['JDK_MISSING', 'ADB_MISSING', 'AVD_LIST_FAILED']);
  ctx.env.ANDROID_HOME = temp(t);
  ctx.run = async (file, args, options) => args[0] === '--version' ? { stdout: 'openjdk 17', stderr: '' } : original(file, args, options);
  assert.deepEqual(issues(await androidAdapter.preflight!(ctx)), ['JDK_VERSION', 'SDK_MISSING', 'NDK_MISSING', 'EMULATOR_MISSING']);
  ctx.env.ADB_SERVER_SOCKET = 'secret';
  assert.deepEqual(issues([await androidAdapter.probeDevice!(ctx, 'bad-id')]), ['DEVICE_INVALID']);
  assert.deepEqual(issues([await androidAdapter.probeDevice!(ctx, 'emulator-5554')]), ['ADB_UNAVAILABLE']);
  delete ctx.env.ADB_SERVER_SOCKET;
  ctx.env.ANDROID_ADB_SERVER_PORT = String(await mockAdb(t, (_, socket) => socket.end('FAIL0006secret')));
  assert.deepEqual(issues([await androidAdapter.probeDevice!(ctx, 'emulator-5554')]), ['ADB_PROTOCOL']);
});

test('build fingerprint has no emulator or adb dependency', async t => {
  const { ctx, calls } = environment(t);
  ctx.env.ADB_SERVER_SOCKET = 'secret';
  assert.deepEqual(issues([await androidAdapter.probeDevice!(ctx, 'bad-id')]), ['DEVICE_INVALID']);
  assert.equal((await androidAdapter.fingerprint(ctx)).abi, 'arm64-v8a');
  assert.deepEqual(calls.map(call => call.args), [['--version']]);
  ctx.env.JAVA_TOOL_OPTIONS = 'secret';
  await assert.rejects(androidAdapter.fingerprint(ctx), DiagnosticError);
});
