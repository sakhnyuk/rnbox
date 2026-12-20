import assert from 'node:assert/strict';
import { rmSync, mkdirSync, writeFileSync, readFileSync, statSync, readdirSync, unlinkSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { iosAdapter } from '../src/build/ios.js';
import { DiagnosticError, type EnvironmentIssue } from '../src/build/diagnostics.js';
import type { Context, Run } from '../src/build/types.js';
import { fixtureProject, fixtureRun } from './build-fixture.js';
import { podfile, writeIOSProject } from './ios-project-fixture.js';
import { selectHost } from '../src/build/hosts.js';
import { temp } from './fixture.js';

function issue(stage: EnvironmentIssue['stage'], code: EnvironmentIssue['code'], detail?: RegExp) {
  return (error: unknown) => {
    assert(error instanceof DiagnosticError);
    assert.equal(error.issue.stage, stage);
    assert.equal(error.issue.code, code);
    if (detail) assert.match(error.message, detail);
    return true;
  };
}

const first = '8FD1E333-E745-4ED9-83C1-A9AC852A2952';
const second = 'C8A8155F-DC3A-4825-88B3-AF9F3A4F48D2';
const simulator = { udid: first, state: 'Booted', isAvailable: true };
const ios = 'com.apple.CoreSimulator.SimRuntime.iOS-27-3';
const reply = (stdout: string) => ({ stdout, stderr: '' });
const tools: Run = async (file, args) => {
  if (file === 'uname') return reply('Darwin arm64\n');
  if (file === 'xcodebuild') return reply('Xcode 27.3\nBuild version 27C47\n');
  if (file === 'pod') return reply('1.17.0');
  if (file === 'plutil') return reply(readFileSync(args.at(-1)!, 'utf8'));
  if (file === 'ruby') return reply('1.28.1');
  if (args[0] === '--sdk') return reply(args[2] === '--show-sdk-version' ? '27.3' : '24C60');
  if (args[0] === 'simctl') return reply(JSON.stringify({ devices: { [ios]: [simulator] } }));
  throw new Error('Unexpected tool ' + file);
};

function context(t: TestContext, run = tools, config?: Parameters<typeof writeIOSProject>[1]): Context {
  const root = temp(t);
  writeIOSProject(root, config);
  return { project: fixtureProject(root, 'ios', 'plain'), templateDir: 'host', env: {}, run };
}

test('iOS selects only available, booted iOS 16+ devices and resolves explicit UDIDs', async t => {
  const devices = {
    [ios]: [simulator, { ...simulator, udid: second, state: 'Shutdown' }, { ...simulator, isAvailable: false }],
    'com.apple.CoreSimulator.SimRuntime.tvOS-27-3': [simulator],
    'com.apple.CoreSimulator.SimRuntime.iOS-15-5': [simulator],
  };
  const ctx = context(t, async () => reply(JSON.stringify({ devices, runtimes: [{ identifier: ios, isAvailable: true }] })));
  assert.equal(await iosAdapter.selectDevice(ctx), first);
  await assert.rejects(iosAdapter.selectDevice(ctx, second), issue('device', 'DEVICE_STOPPED'));
  devices[ios]!.push({ ...simulator, udid: second });
  await assert.rejects(iosAdapter.selectDevice(ctx), issue('device', 'DEVICE_AMBIGUOUS'));
  assert.equal(await iosAdapter.selectDevice(ctx, second.toLowerCase()), second);
  devices[ios] = [];
  await assert.rejects(iosAdapter.selectDevice(ctx), issue('device', 'NO_DEVICES'));
  await assert.rejects(iosAdapter.selectDevice(context(t, async () => reply('bad'))), issue('device', 'SIMCTL_FAILED'));
});

test('iOS doctor reports independent failures without installing or launching', async t => {
  const { run, calls } = fixtureRun(async (file, args) => {
    if (file === 'pod') throw new Error('missing pod');
    if (file === 'xcodebuild') return reply('');
    return tools(file, args);
  });
  const checks = await iosAdapter.doctor(context(t, run), second);
  assert.deepEqual(checks.filter(c => !c.ok).map(c => c.name), ['xcode', 'cocoaPods', 'device']);
  assert.equal(calls.some(c => c.args.includes('install') || c.args.includes('launch')), false);
  assert.ok((await iosAdapter.doctor(context(t))).every(c => c.ok));
});

test('iOS fingerprint is independent of the device and project path, and tracks SDK changes', async t => {
  const { run, calls } = fixtureRun(tools);
  const inputs = await iosAdapter.fingerprint(context(t, run));
  assert.deepEqual(await iosAdapter.fingerprint(context(t, run)), inputs);
  assert.equal(inputs.xcode, 'Xcode 27.3 Build version 27C47');
  assert.equal(calls.some(c => c.args.includes('simctl')), false);
  const changed = context(t, (file, args) => args.includes('--show-sdk-build-version')
    ? Promise.resolve(reply('24C61')) : tools(file, args));
  assert.notDeepEqual(await iosAdapter.fingerprint(changed), inputs);
  changed.env.HERMES_ENGINE_TARBALL_PATH = '/override';
  await assert.rejects(iosAdapter.fingerprint(changed), issue('project', 'PROJECT_INCOMPATIBLE', /параметры сборки/));
});

test('iOS rejects manual pods and Xcode resources before cache lookup', async t => {
  const ctx = context(t);
  writeFileSync(join(ctx.project.root, 'ios/Podfile'), podfile + "\npod 'Other'\n");
  await assert.rejects(iosAdapter.fingerprint(ctx), issue('project', 'PROJECT_INCOMPATIBLE', /Podfile/));
  const extra = context(t, tools, { resource: 'Font.ttf' });
  await assert.rejects(iosAdapter.fingerprint(extra), issue('project', 'PROJECT_INCOMPATIBLE', /ресурсов/));
});

test('iOS binds private one-shot requests to the selected host without secrets in argv or env', async t => {
  const dir = temp(t);
  mkdirSync(join(dir, 'tmp'));
  const connectUrl = 'rnbox://connect?port=8712&token=' + 'a'.repeat(64);
  for (const host of ['managed', 'injected'] as const) {
    const id = host === 'managed' ? 'local.rnbox.host' : 'local.rnbox.injected';
    const { run, calls } = fixtureRun(async (_, args) => {
      if (args[1] === 'get_app_container') return reply(dir + '\n');
      if (args[1] === 'launch') {
        const path = join(dir, 'tmp', args.at(-1)!);
        assert.equal(statSync(path).mode & 0o777, 0o600);
        assert.equal(readFileSync(path, 'utf8'), connectUrl);
        unlinkSync(path);
      }
      return reply('');
    });
    const ctx = { ...context(t, run), host, device: second, artifact: '/cache/RNBox.app', connectUrl };
    await assert.rejects(iosAdapter.installAndConnect({ ...ctx, device: 'booted' }), issue('device', 'DEVICE_INVALID'));
    await iosAdapter.installAndConnect(ctx);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0]?.args, ['simctl', 'install', second, ctx.artifact]);
    assert.deepEqual(calls[1]?.args, ['simctl', 'get_app_container', second, id, 'data']);
    assert.deepEqual(calls[2]?.args.slice(0, -1), ['simctl', 'launch', '--terminate-running-process', second, id]);
    assert.ok(calls.every(c => c.options.sensitive && !JSON.stringify(c).includes('a'.repeat(64))));
    const failed = fixtureRun(async (_, args) => {
      if (args[1] === 'launch') throw new Error(connectUrl);
      return reply(dir);
    });
    await assert.rejects(iosAdapter.installAndConnect({ ...ctx, run: failed.run }), issue('launch', 'LAUNCH_FAILED'));
    assert.deepEqual(readdirSync(join(dir, 'tmp')), []);
  }
});

test('iOS refuses a symlinked container tmp and stops after installation failure', async t => {
  const dir = temp(t);
  symlinkSync(temp(t), join(dir, 'tmp'));
  const { run, calls } = fixtureRun(async () => reply(dir));
  const ctx = { ...context(t, run), device: second, artifact: '/cache/RNBox.app', connectUrl: 'secret' };
  await assert.rejects(iosAdapter.installAndConnect(ctx), issue('launch', 'LAUNCH_FAILED'));
  assert.equal(calls.length, 2);
  const failed = fixtureRun(async () => { throw new Error('install failed'); });
  await assert.rejects(iosAdapter.installAndConnect({ ...ctx, run: failed.run }), issue('install', 'INSTALL_FAILED'));
  assert.equal(failed.calls.length, 1);
});

test('iOS evaluates both modes and preserves custom initialization and Objective-C modules only in injected', async t => {
  const standard = await iosAdapter.analyze!(context(t));
  assert.deepEqual(standard, { managed: { ok: true }, injected: { ok: true } });
  assert.equal(selectHost('auto', standard).selected, 'managed');
  for (const config of [
    { extra: 'Widget.m' }, { extra: 'Payment.mm' }, { resource: 'Icons.ttf' },
    { changeApp: (s: string) => s.replace('return true', 'InitializeSDK()\nreturn true') },
  ]) {
    const ctx = context(t, tools, config);
    const result = await iosAdapter.analyze!(ctx);
    assert.equal(selectHost('auto', result).selected, 'injected');
    assert.equal(selectHost('managed', result).selected, null);
    assert.equal((await iosAdapter.fingerprint({ ...ctx, host: 'injected' })).xcodeproj, '1.28.1');
    await assert.rejects(iosAdapter.fingerprint(ctx), issue('project', 'PROJECT_INCOMPATIBLE', /ручное/));
  }
});

test('iOS rejects ambiguous entry points, custom providers, repeat scenes and ID collisions', async t => {
  for (const [config, reason] of [
    [{ extra: 'AppDelegate.mm' }, /Objective-C/],
    [{ extra: 'main.m' }, /Objective-C/],
    [{ multiple: true }, /сцен/],
    [{ id: 'local.rnbox.injected' }, /bundle ID/],
    [{ changeApp: (s: string) => s.replace('@main', '@UIApplicationMain') }, /AppDelegate/],
    [{ changeScene: (s: string) => s.replace('RCTAppDependencyProvider()', 'AppProvider()') }, /provider/],
    [{ changeScene: (s: string) => s.replace('RCTReactNativeFactory(delegate:', 'OtherFactory(delegate:') }, /фабрика/],
    [{ changeScene: (s: string) => s.replace('guard let', 'startReactNative()\n guard let') }, /SceneDelegate/],
    [{ changeScene: (s: string) => s.replace('Example', 'Other') }, /SceneDelegate/],
    [{ changeScene: (s: string) => s.replace('class SceneDelegate', 'final class SceneDelegate') }, /SceneDelegate/],
  ] as const) {
    const result = await iosAdapter.analyze!(context(t, tools, config));
    for (const candidate of Object.values(result)) {
      assert(!candidate.ok);
      assert.match(candidate.issue.reason, reason);
      assert.ok(candidate.issue.hint);
    }
  }
});

test('iOS requires an app lock for injected while managed resolves the template lock', async t => {
  const ctx = context(t);
  unlinkSync(join(ctx.project.root, 'ios/Podfile.lock'));
  const result = await iosAdapter.analyze!(ctx);
  assert(result.managed.ok && !result.injected.ok);
  assert.match(result.injected.issue.reason, /Podfile.lock/);
  await assert.rejects(iosAdapter.fingerprint({ ...ctx, host: 'injected' }), issue('project', 'PROJECT_INCOMPATIBLE'));
  await assert.rejects(iosAdapter.analyze!({ ...ctx, signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('iOS injects only in the staged app after deployment Pods and validates scene, key and bundle ID', async t => {
  const ctx = context(t, tools, { extra: 'Widget.m' });
  const workDir = temp(t);
  const hostDir = join(workDir, 'host');
  const cwd = join(hostDir, 'ios');
  const outDir = join(workDir, 'out');
  const product = join(workDir, 'DerivedData/Build/Products/Debug-iphonesimulator/App.app');
  const key = 'b'.repeat(64);
  const info = {
    CFBundleIdentifier: 'local.rnbox.injected', CFBundleExecutable: 'App', RNBoxBuildKey: key, DTPlatformName: 'iphonesimulator',
    UIApplicationSceneManifest: { UISceneConfigurations: {
      UIWindowSceneSessionRoleApplication: [{ UISceneDelegateClassName: 'App.RNBoxSceneDelegate' }],
    } },
  };
  mkdirSync(outDir);
  writeIOSProject(hostDir, { extra: 'Widget.m' });
  const { run, calls } = fixtureRun(async (file, args, options) => {
    if (file === 'plutil') {
      if (args.at(-1) === join(product, 'Info.plist')) return reply(JSON.stringify(info));
      assert(args.at(-1)!.startsWith(cwd));
      return tools(file, args);
    }
    if (file === 'xcrun') return reply('platform IOSSIMULATOR');
    assert.equal(options?.cwd, cwd);
    assert(options.sensitive);
    if (file === 'pod') assert.deepEqual(args, ['install', '--deployment']);
    else if (file === 'ruby') {
      assert.deepEqual(args.slice(-2), ['App', 'local.rnbox.injected']);
      assert.match(args[0]!, /Injected\/prepare.rb$/);
      mkdirSync(join(cwd, 'RNBoxInjected'), { recursive: true });
    } else if (file === 'xcodebuild') {
      assert.match(readFileSync(join(cwd, 'RNBoxInjected/RNBoxBuild.h'), 'utf8'), /RNBOX_ASYNC_STORAGE 0/);
      for (const arg of ['Debug', 'App.xcworkspace', 'App', 'SKIP_BUNDLING=1', 'RNBOX_BUILD_KEY=' + key]) {
        assert.ok(args.includes(arg));
      }
      mkdirSync(product, { recursive: true });
      writeFileSync(join(product, 'App'), 'fixture', { mode: 0o755 });
      for (const lib of ['React', 'ReactNativeDependencies', 'hermesvm']) {
        const framework = join(product, 'Frameworks', lib + '.framework');
        mkdirSync(framework, { recursive: true });
        writeFileSync(join(framework, lib), '');
      }
    } else throw new Error('Unexpected tool');
    return reply('');
  });
  const build = () => iosAdapter.build({ ...ctx, run, host: 'injected', workDir, hostDir, key, outDir });
  const scene = info.UIApplicationSceneManifest.UISceneConfigurations.UIWindowSceneSessionRoleApplication[0]!;
  for (const [field, key, value] of [
    [scene, 'UISceneDelegateClassName', 'App.SceneDelegate'],
    [info, 'CFBundleIdentifier', 'example.app'],
    [info, 'RNBoxBuildKey', 'c'.repeat(64)],
  ] as const) {
    const record = field as Record<string, unknown>;
    const original = record[key];
    record[key] = value;
    await assert.rejects(build(), issue('build', 'BUILD_FAILED', /ключ сборки/));
    // Each real build gets a new staging directory. Drop the previous mock injection.
    rmSync(join(cwd, 'RNBoxInjected'), { recursive: true });
    assert.deepEqual(readdirSync(outDir), []);
    record[key] = original;
  }
  assert.deepEqual(await build(), { appId: 'local.rnbox.injected', relativePath: 'RNBox.app' });
  assert.deepEqual(calls.filter(c => ['ruby', 'pod', 'xcodebuild'].includes(c.file)).map(c => c.file),
    Array(4).fill(['pod', 'ruby', 'xcodebuild']).flat());
  assert.deepEqual(readdirSync(outDir), ['RNBox.app']);
  assert(!readdirSync(join(ctx.project.root, 'ios')).includes('RNBoxInjected'));
});

test('iOS rejects inherited bridging headers and detects injection directory collisions', async t => {
  const ctx = context(t);
  const iosDir = join(ctx.project.root, 'ios');
  mkdirSync(join(iosDir, 'RNBoxInjected'));
  assert.equal((await iosAdapter.analyze!(ctx)).injected.ok, false);
  const path = join(iosDir, 'App.xcodeproj/project.pbxproj');
  const project = JSON.parse(readFileSync(path, 'utf8'));
  project.objects.projectDebug = { isa: 'XCBuildConfiguration', name: 'Debug',
    buildSettings: { SWIFT_OBJC_BRIDGING_HEADER: 'App/Bridge.h' } };
  writeFileSync(path, JSON.stringify(project));
  assert.equal((await iosAdapter.analyze!(ctx)).managed.ok, false);
});
