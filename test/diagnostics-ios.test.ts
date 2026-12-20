import assert from 'node:assert/strict';
import { mkdirSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { relay } from './ios-fixture.js';
import { temp } from './fixture.js';
import { test } from 'node:test';
import { jsSignalSchema } from '../src/diagnostics-protocol.js';
import { iosAdapter } from '../src/build/ios.js';
import { DiagnosticError } from '../src/build/diagnostics.js';
import type { Context, Run } from '../src/build/types.js';
import { fixtureProject, fixtureRun } from './build-fixture.js';

const id = '8FD1E333-E745-4ED9-83C1-A9AC852A2952';
const other = 'C8A8155F-DC3A-4825-88B3-AF9F3A4F48D2';
const identifier = 'com.apple.CoreSimulator.SimRuntime.iOS-27-3';
const runtime = { identifier, isAvailable: true };
const device = { udid: id, state: 'Booted', isAvailable: true };
const reply = (stdout: string) => ({ stdout, stderr: '' });
function context(run: Run): Context {
  return { project: fixtureProject('.', 'ios', 'plain'), templateDir: 'host', env: {}, run };
}
function list(devices: typeof device[], runtimes = [runtime]) {
  return context(async () => reply(JSON.stringify({ devices: { [identifier]: devices }, runtimes })));
}

test('iOS distinguishes runtime, device inventory, availability and selection failures', async () => {
  const cases: [Context, string, string?][] = [
    [list([], []), 'NO_RUNTIME'],
    [list([], [{ ...runtime, isAvailable: false }]), 'RUNTIME_UNAVAILABLE'],
    [list([]), 'NO_DEVICES'],
    [list([{ ...device, state: 'Shutdown' }]), 'DEVICE_STOPPED'],
    [list([{ ...device, isAvailable: false }]), 'DEVICE_UNAVAILABLE', id],
    [list([device]), 'DEVICE_NOT_FOUND', other],
    [list([device, { ...device, udid: other }]), 'DEVICE_AMBIGUOUS'],
    [context(async () => reply('not-json')), 'SIMCTL_FAILED'],
  ];
  for (const [ctx, code, selected] of cases) {
    await assert.rejects(iosAdapter.selectDevice(ctx, selected), error => {
      assert(error instanceof DiagnosticError);
      assert.equal(error.issue.stage, 'device');
      assert.equal(error.issue.code, code);
      return true;
    });
  }
});

test('iOS preflight needs no project and probeDevice checks only the original UDID', async () => {
  const secret = 'private-fixture-token';
  const { calls, run } = fixtureRun(async (file, args) => {
    if (file === 'uname') return reply('Darwin arm64');
    if (args[0] === 'simctl') return reply(JSON.stringify({
      devices: { [identifier]: [device, { ...device, udid: other, state: 'Shutdown' }] }, runtimes: [runtime],
    }));
    throw new Error(secret);
  });
  const checks = await iosAdapter.preflight!({ env: {}, run }, id.toLowerCase());
  assert.deepEqual(checks.map(c => c.ok ? c.value : [c.issue?.stage, c.issue?.code]), [
    'arm64', ['environment', 'XCODE_MISSING'], ['environment', 'SDK_MISSING'],
    ['environment', 'SDK_MISSING'], ['environment', 'PODS_MISSING'], id,
  ]);
  assert(!JSON.stringify(checks).includes(secret));
  assert(calls.every(c => c.options.sensitive && c.options.timeoutMs && c.options.timeoutMs <= 10_000));
  const probe = await iosAdapter.probeDevice!({ env: {}, run }, other);
  assert(!probe.ok && probe.issue?.code === 'DEVICE_STOPPED');
  assert.deepEqual(calls.filter(c => c.args[0] === 'simctl').map(c => c.args),
    Array(2).fill(['simctl', 'list', '--json']));
  const before = calls.length;
  const invalid = await iosAdapter.probeDevice!({ env: {}, run }, secret);
  assert(!invalid.ok && invalid.issue?.code === 'DEVICE_INVALID' && !JSON.stringify(invalid).includes(secret));
  assert.equal(calls.length, before);
  await assert.rejects(iosAdapter.probeDevice!({ env: {}, run, signal: AbortSignal.abort() }, id), { name: 'AbortError' });
  assert.equal(calls.length, before);
});

test('iOS bounds candidates and separates missing evidence from absence', async () => {
  const devices = Array.from({ length: 25 }, () => ({ ...device, udid: crypto.randomUUID() }));
  const checks = await iosAdapter.preflight!(list(devices));
  const selection = checks.find(c => c.name === 'device');
  assert(selection && !selection.ok);
  assert.deepEqual(selection.issue?.candidates, devices.slice(0, 16).map(d => d.udid));
  const bad = await iosAdapter.probeDevice!(context(async () => { throw new Error('secret'); }), id);
  assert(!bad.ok && bad.issue?.code === 'SIMCTL_FAILED' && !JSON.stringify(bad).includes('secret'));
  const changing = await iosAdapter.probeDevice!(list([{ ...device, state: 'Booting' }]), id);
  assert(!changing.ok && changing.issue?.code === 'DEVICE_UNAVAILABLE');
  const stale = await iosAdapter.probeDevice!(list([device], [
    { ...runtime, isAvailable: false }, { identifier: identifier + '-1', isAvailable: true },
  ]), id);
  assert(!stale.ok && stale.issue?.code === 'RUNTIME_UNAVAILABLE');
});

test('iOS install, launch and project failures never publish raw errors, paths or link', async t => {
  const container = temp(t);
  mkdirSync(join(container, 'tmp'));
  const secret = 'private-fixture-token';
  const connectUrl = 'rnbox://connect?port=1234&token=' + 'd'.repeat(64);
  for (const [stage, code] of [['install', 'INSTALL_FAILED'], ['launch', 'LAUNCH_FAILED'],
    ['project', 'PROJECT_INVALID']] as const) {
    const { calls, run } = fixtureRun(async (_, args) => {
      if (args[1] === stage) throw new Error(secret + connectUrl);
      if (args[1] === 'get_app_container') return reply(container);
      return reply('');
    });
    const ctx = { ...context(run), device: id, artifact: '/' + secret, connectUrl,
      project: fixtureProject('/' + secret, 'ios', 'plain') };
    const check = (error: unknown) => {
      assert(error instanceof DiagnosticError);
      assert.equal(error.issue.stage, stage);
      assert.equal(error.issue.code, code);
      for (const text of [error.message, JSON.stringify(error)]) {
        assert(!text.includes(secret) && !text.includes('d'.repeat(64)));
      }
      return true;
    };
    if (stage === 'project') {
      const report = await iosAdapter.doctor(ctx);
      const config = report.find(c => c.name === 'configuration');
      assert(config && !config.ok && config.issue);
      check(new DiagnosticError(config.issue));
      assert(!JSON.stringify(report).includes(secret));
    } else {
      await assert.rejects(iosAdapter.installAndConnect(ctx), check);
      assert.deepEqual(calls.map(c => c.args[1]), stage === 'install' ? ['install'] : ['install', 'get_app_container', 'launch']);
    }
  }
});

test('iOS build distinguishes Pods and Xcode without leaking build logs', async t => {
  const workDir = temp(t);
  const hostDir = join(workDir, 'private-fixture-token');
  mkdirSync(join(hostDir, 'ios'), { recursive: true });
  copyFileSync('host/ios/Podfile.lock', join(hostDir, 'ios/Podfile.lock'));
  const dir = join(hostDir, 'ios/build/generated/ios/ReactCodegen');
  mkdirSync(dir, { recursive: true });
  for (const { codegen } of Object.values(relay.native)) writeFileSync(join(dir, codegen + 'JSI.h'), 'generated');
  writeFileSync(join(dir, 'RCTThirdPartyComponentsProvider.mm'),
    '@"RNSScreen": NSClassFromString(@"RNSScreenView"), @"RNCSafeAreaProvider": NSClassFromString(@"Provider")');
  for (const tool of ['pod', 'xcodebuild']) {
    const { calls, run } = fixtureRun(async file => {
      if (file === tool) throw new Error(hostDir);
      return reply('');
    });
    await assert.rejects(iosAdapter.build({
      ...context(run), project: relay, key: '1'.repeat(64), hostDir,
      workDir, outDir: join(workDir, 'out'),
    }), error => {
      assert(error instanceof DiagnosticError);
      assert.equal(error.issue.stage, 'build');
      assert.equal(error.issue.code, 'BUILD_FAILED');
      assert.match(error.message, tool === 'pod' ? /CocoaPods/ : /xcodebuild/);
      assert(!JSON.stringify(error).includes('private-fixture-token'));
      return true;
    });
    assert(calls.every(c => c.options.sensitive));
    assert.deepEqual(calls.map(c => c.file), tool === 'pod' ? ['pod'] : ['pod', 'xcodebuild']);
  }
});

test('Foundation loss-count fixtures agree with the wire schema', () => {
  for (const line of readFileSync('host/ios/Tests/diagnostics.jsonl', 'utf8').trim().split('\n')) {
    const { valid, signal } = JSON.parse(line);
    assert.equal(jsSignalSchema.safeParse(signal).success, valid);
  }
});
