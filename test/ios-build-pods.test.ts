import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { iosAdapter } from '../src/build/ios.js';
import { checkProject } from '../src/build/ios/project.js';
import { verifyCodegen, verifyPods } from '../src/build/ios/pods.js';
import { fixtureProject, fixtureRun } from './build-fixture.js';
import { iosModule, relay } from './ios-fixture.js';
import { temp } from './fixture.js';

const lock = readFileSync('host/ios/Podfile.lock', 'utf8');
const plain = fixtureProject('.', 'ios', 'plain');
const minimal = lock.replace(/^  - (?:RNScreens|react-native-safe-area-context|RNCAsyncStorage).*\n/gm, '');

test('iOS accepts only the selected modules with the pinned RN and Hermes pods', () => {
  verifyPods(lock, lock, relay);
  verifyPods(lock, minimal, plain);
  assert.throws(() => verifyPods(lock, minimal, relay), /RNCAsyncStorage|RNScreens|safe-area/);
  assert.throws(() => verifyPods(lock, lock, plain), /RNCAsyncStorage|RNScreens|safe-area/);
  assert.throws(() => verifyPods(lock, lock.replace('hermes-engine (260318099.0.5)', 'hermes-engine (1)'), relay), /hermes-engine/);
  assert.throws(() => verifyPods(lock, lock.replace('PODS:', 'PODS:\n  - Other (1)'), relay), /unexpected dependency/);
  assert.throws(() => verifyPods(lock, '', relay), /Podfile.lock/);
});

test('iOS supports each optional module independently, including subspecs', () => {
  for (const [name, pod, feature] of [
    ['react-native-screens', 'RNScreens', 'screens'],
    ['@react-native-async-storage/async-storage', 'RNCAsyncStorage', 'asyncStorage'],
    ['react-native-safe-area-context', 'react-native-safe-area-context', 'safeArea'],
  ] as const) {
    const selected = lock.split('\n').filter(line => !/^  - (?:RNScreens|react-native-safe-area-context|RNCAsyncStorage)/.test(line)
      || line.startsWith('  - ' + pod)).join('\n');
    const project = { ...plain, modules: { [name]: relay.modules[name]! },
      native: { [name]: relay.native[name]! }, features: { ...plain.features, [feature]: true } };
    verifyPods(lock, selected, project);
    assert.throws(() => verifyPods(lock, selected, { ...project, modules: { [name]: '99' } }), /Incompatible/);
  }
});

test('iOS stages only inside the private host and withholds an app with the wrong key', async t => {
  const workDir = temp(t);
  const hostDir = join(workDir, 'host');
  const outDir = join(workDir, 'out');
  const cwd = join(hostDir, 'ios');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(outDir);
  writeFileSync(join(cwd, 'Podfile.lock'), lock);
  const key = 'a'.repeat(64);
  const { run, calls } = fixtureRun(async (file, args, options) => {
    if (file === 'pod' || file === 'xcodebuild') {
      assert.equal(options?.env?.PATH?.split(':')[0], dirname(process.execPath));
    }
    if (file === 'pod') {
      assert.equal(options?.cwd, cwd);
      assert.deepEqual(args, ['install']);
      assert.match(readFileSync(join(cwd, 'RNBoxBuild.h'), 'utf8'), /RNBOX_ASYNC_STORAGE 0/);
      assert.match(readFileSync(join(cwd, 'RNBoxBuild.h'), 'utf8'), /RNBOX_MMKV 0/);
      writeFileSync(join(cwd, 'Podfile.lock'), minimal);
    } else if (file === 'xcodebuild') {
      assert.equal(options?.cwd, cwd);
      for (const value of ['Debug', 'ARCHS=arm64', 'iphonesimulator', 'RNBOX_BUILD_KEY=' + key]) {
        assert.ok(args.includes(value));
      }
    } else if (file === 'plutil') {
      return { stdout: JSON.stringify({ CFBundleIdentifier: 'local.rnbox.host', CFBundleExecutable: 'RNBox',
        RNBoxBuildKey: 'b'.repeat(64), DTPlatformName: 'iphonesimulator' }), stderr: '' };
    } else throw new Error('Unexpected command ' + file);
    return { stdout: '', stderr: '' };
  });
  const ctx = { workDir, hostDir, outDir, key, project: plain, env: {}, templateDir: 'host', run };
  await assert.rejects(iosAdapter.build(ctx), /build key/);
  assert.deepEqual(calls.map(c => c.file), ['pod', 'xcodebuild', 'plutil']);
  assert.deepEqual(readdirSync(outDir), []);
  assert.equal(readFileSync('host/ios/Podfile.lock', 'utf8'), lock);
  await assert.rejects(iosAdapter.build({ ...ctx, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(calls.length, 3);
});

const nitro = 'react-native-nitro-modules';
const mmkv = 'react-native-mmkv';

const storage = {
  ...plain, modules: { [nitro]: '0.37.2', [mmkv]: '4.3.2' },
  native: {
    [nitro]: iosModule(nitro, '0.37.2', 'NitroModules', 'NitroModulesSpec'),
    [mmkv]: iosModule(mmkv, '4.3.2', 'NitroMmkv', null, [nitro]),
  },
};

const storageLock = minimal.replace('PODS:', `PODS:
  - MMKVCore (2.4.0)
  - NitroMmkv (4.3.2):
    - MMKVCore (= 2.4.0)
    - NitroModules
  - NitroModules (0.37.2):`).replace('EXTERNAL SOURCES:', `EXTERNAL SOURCES:
  NitroMmkv:
    :path: "../node_modules/react-native-mmkv"
  NitroModules:
    :path: "../node_modules/react-native-nitro-modules"`);

test('iOS checks autolinked Nitro and MMKV against their own pods and pinned MMKVCore', () => {
  verifyPods(lock, storageLock, storage);
  assert.throws(() => verifyPods(lock, storageLock.replace('MMKVCore (2.4.0)', 'MMKVCore (2.5.0)'), storage), /MMKVCore/);
  assert.throws(() => verifyPods(lock, storageLock.replace('  - NitroModules (0.37.2):', ''), storage), /NitroModules/);
  assert.throws(() => verifyPods(lock, storageLock.replace('../node_modules/react-native-mmkv', '../outside'), storage), /NitroMmkv/);
  assert.throws(() => verifyPods(lock, storageLock.replace('PODS:', 'PODS:\n  - NitroMmkv/extra (4.3.2)'), storage));
  assert.throws(() => verifyPods(lock, storageLock.replace('PODS:', 'PODS:\n  - NitroModules (0.37.2)'), storage));
  assert.throws(() => verifyPods(lock, storageLock, { ...storage, modules: { [mmkv]: '4.3.2' } }));
});

test('iOS requires generated JSI and the expected Fabric provider before compilation', async t => {
  const cwd = temp(t);
  const dir = join(cwd, 'build/generated/ios/ReactCodegen');
  mkdirSync(dir, { recursive: true });
  await assert.rejects(verifyCodegen(cwd, storage), /Codegen.*NitroModules/);
  writeFileSync(join(dir, 'NitroModulesSpecJSI.h'), 'generated');
  await verifyCodegen(cwd, storage);
  const svg = 'react-native-svg';
  const project = { ...plain, modules: { [svg]: '15.16.2' },
    native: { [svg]: iosModule(svg, '15.16.2', 'RNSVG', 'rnsvg') } };
  writeFileSync(join(dir, 'rnsvgJSI.h'), 'generated');
  const provider = join(dir, 'RCTThirdPartyComponentsProvider.mm');
  writeFileSync(provider, '@"RNSScreen": NSClassFromString(@"RNSScreenView")');
  await assert.rejects(verifyCodegen(cwd, project), /Codegen.*RNSVG/);
  writeFileSync(provider, '@"RNSVGCircle": NSClassFromString(@"RNSVGCircle")');
  await verifyCodegen(cwd, project);
});

test('iOS rejects unrecognised podspec and codegen identities before cache lookup', async t => {
  const ctx = { project: storage, env: {}, run: fixtureRun(async () => ({ stdout: '', stderr: '' })).run,
    templateDir: temp(t) };
  for (const changes of [{ ios: { podspecPath: '../private/secret' } }, { codegen: null }]) {
    const native = { ...storage.native, [nitro]: { ...storage.native[nitro], ...changes } };
    await assert.rejects(checkProject({ ...ctx, project: { ...storage, native } }), error => {
      assert(error instanceof Error);
      assert.match(error.message, /NitroModules/);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    });
  }
});

test('iOS generates the MMKV flag in staging and refuses missing Nitro Codegen before Xcode', async t => {
  const workDir = temp(t);
  const hostDir = join(workDir, 'host');
  const cwd = join(hostDir, 'ios');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'Podfile.lock'), lock);
  const { run, calls } = fixtureRun(async () => {
    writeFileSync(join(cwd, 'Podfile.lock'), storageLock);
    return { stdout: '', stderr: '' };
  });
  const ctx = { workDir, hostDir, outDir: join(workDir, 'out'), key: 'a'.repeat(64), project: storage,
    env: {}, templateDir: 'host', run };
  await assert.rejects(iosAdapter.build(ctx), /Codegen.*NitroModules/);
  assert.deepEqual(calls.map(c => c.file), ['pod']);
  assert.match(readFileSync(join(cwd, 'RNBoxBuild.h'), 'utf8'), /RNBOX_MMKV 1/);
});

test('iOS validates Worklets and Reanimated subspecs and rejects missing native peers', () => {
  const worklets = 'react-native-worklets';
  const reanimated = 'react-native-reanimated';
  const project = { ...plain, modules: { [worklets]: '0.14.2', [reanimated]: '4.8.1' }, native: {
    [worklets]: iosModule(worklets, '0.14.2', 'RNWorklets', 'rnworklets'),
    [reanimated]: iosModule(reanimated, '4.8.1', 'RNReanimated', 'rnreanimated', [worklets]),
  } };
  const animation = minimal.replace('PODS:', `PODS:
  - RNWorklets (0.14.2):
  - RNWorklets/apple (0.14.2)
  - RNWorklets/common (0.14.2)
  - RNReanimated (4.8.1):
  - RNReanimated/apple (4.8.1)
  - RNReanimated/common (4.8.1)
  - RNReanimated/view (4.8.1)`).replace('EXTERNAL SOURCES:', `EXTERNAL SOURCES:
  RNWorklets:
    :path: "../node_modules/react-native-worklets"
  RNReanimated:
    :path: "../node_modules/react-native-reanimated"`);
  verifyPods(lock, animation, project);
  assert.throws(() => verifyPods(lock, animation.replace('  - RNReanimated/view (4.8.1)', ''), project), /RNReanimated/);
  assert.throws(() => verifyPods(lock, animation, { ...project, modules: { [reanimated]: '4.8.1' } }), /autolinking/);
});

test('iOS identifies native build overrides without exposing their values', async t => {
  const ctx = { project: storage, env: { MMKV_LOG_LEVEL: 'private-value' },
    run: fixtureRun(async () => ({ stdout: '', stderr: '' })).run, templateDir: temp(t) };
  await assert.rejects(checkProject(ctx), error => {
    assert(error instanceof Error);
    assert.match(error.message, /NitroMmkv/);
    assert.doesNotMatch(JSON.stringify(error), /private-value/);
    return true;
  });
});

test('Expo validates physical podspec directories and refuses launcher pods in RNBox', async t => {
  const dir = 'node_modules/expo/node_modules/expo-asset/ios';
  const project: typeof plain = {
    ...plain, expo: {
      config: { name: 'Example', slug: 'example', scheme: 'sample', version: '1',
        ios: { bundleIdentifier: 'org.sample' }, android: { package: 'org.sample' },
        plugins: ['expo-router', 'expo-dev-client'] },
      packages: { 'expo-asset': '58.0.21' }, excluded: { 'expo-dev-launcher': '58.1.1' },
      roots: { 'expo-asset': dirname(dir) }, pods: { ExpoAsset: { npm: 'expo-asset', dir } },
    },
  };
  const resolved = minimal.replace('PODS:', 'PODS:\n  - ExpoAsset (58.0.21)')
    .replace('EXTERNAL SOURCES:', 'EXTERNAL SOURCES:\n  ExpoAsset:\n    :path: "../' + dir + '"');
  verifyPods(lock, resolved, project);
  assert.throws(() => verifyPods(lock, resolved.replace(dir, 'node_modules/expo-asset/ios'), project), /source/);
  assert.throws(() => verifyPods(lock, resolved.replace('58.0.21', '58.0.22'), project), /ExpoAsset/);
  assert.throws(() => verifyPods(lock, resolved.replace('PODS:', 'PODS:\n  - expo-dev-launcher (58.1.1)'), project), /unexpected/);
  const ctx = { project, run: fixtureRun(async () => ({ stdout: '', stderr: '' })).run, templateDir: temp(t) };
  for (const name of ['RNS_GAMMA_ENABLED', 'RNS_USE_CXXBRIDGE', 'EX_DEV_CLIENT_NETWORK_INSPECTOR', 'EXPO_USE_PRECOMPILED_MODULES']) {
    await assert.rejects(checkProject({ ...ctx, env: { [name]: 'private-value' } }), /Expo or Screens build settings/);
  }
});
