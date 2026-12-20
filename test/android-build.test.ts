import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { androidAdapter } from '../src/build/android.js';
import { checkAndroidBuild, checkJni, checkPackages } from '../src/build/android/autolinking.js';
import { DiagnosticError } from '../src/build/diagnostics.js';
import { nativeModule } from '../src/build/native.js';
import type { NativeModules } from '../src/build/types.js';
import { fixtureProject, fixtureRun } from './build-fixture.js';

function java(className: string) {
  return { packageImportPath: 'import ' + className + ';', packageInstance: 'new ' + className.split('.').at(-1) + '()' };
}

const base = 'new MainReactPackage(mConfig)';
const list = (...items: string[]) => 'return new ArrayList<>(Arrays.<ReactPackage>asList(\n' +
  [base, ...items].join(',\n // package\n ') + '\n));';

test('PackageList checks exact constructor sets for plain, Relay and pure C++', () => {
  const relay = fixtureProject('/example', 'android', 'relay').native;
  const names = ['com.swmansion.rnscreens.RNScreensPackage', 'com.th3rdwave.safeareacontext.SafeAreaContextPackage',
    'com.reactnativecommunity.asyncstorage.AsyncStoragePackage'];
  Object.values(relay).forEach((module, index) => Object.assign(module.android!, java(names[index]!)));
  const items = names.map(name => 'new ' + name + '()');
  checkPackages(list(), {});
  checkPackages(list(...items.toReversed()), relay);
  checkPackages(list(...items), { ...relay, cpp: { root: 'cpp', version: '1', requires: [],
    codegen: 'Example', android: { sourceDir: 'cpp/src', isPureCxxDependency: true, libraryName: 'Example' } } });
  assert.throws(() => checkPackages(list(), relay));
  assert.throws(() => checkPackages(list(...items), {}));
  assert.throws(() => checkPackages(list(...items, items[0]!), relay));
  assert.throws(() => checkPackages(list('new foo.Other()'), {}));
  assert.throws(() => checkPackages(list(...items).replace('com.swmansion', 'com.other'), relay));
  assert.throws(() => checkPackages(list(...items).replace(base, '// ' + base), relay));
});

test('Android verifies actual Gradle roots, Nitro Codegen targets and packaged MMKV JNI independently', t => {
  const root = mkdtempSync(join(tmpdir(), 'android host '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function write(file: string, value: string) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, value);
  }
  const build = join(root, 'android/app/build');
  const generated = join(build, 'generated/autolinking/src/main');
  const native: NativeModules = {};
  const dependencies: Record<string, unknown> = {};
  const packages: string[] = [];
  const nitro = 'react-native-nitro-modules';
  for (const [name, className] of [[nitro, 'com.margelo.nitro.NitroModulesPackage'],
    ['react-native-mmkv', 'com.margelo.nitro.mmkv.NitroMmkvPackage']] as const) {
    const dir = join(root, 'node_modules', name);
    const sourceDir = join(dir, 'android');
    const android = { sourceDir, ...java(className), cmakeListsPath: join(sourceDir, 'build/generated/jni/CMakeLists.txt'),
      ...(name === nitro && { libraryName: 'NitroModulesSpec' }) };
    dependencies[name] = { name, root: dir, platforms: { android } };
    native[name] = nativeModule(root, dir, 'android', android, '1', null, name === nitro ? [] : [nitro]);
    packages.push('new ' + className + '()');
  }
  const config = JSON.stringify({ root, reactNativePath: join(root, 'node_modules/react-native'), dependencies });
  const gradle = join(root, 'android/build/generated/autolinking/autolinking.json');
  write(gradle, config);
  write(join(generated, 'java/com/facebook/react/PackageList.java'), list(...packages));
  const cmake = join(root, native[nitro]!.android!.cmakeListsPath!);
  write(cmake, '');
  const targets = join(build, 'rnbox/arm64-v8a.txt');
  const target = 'react_codegen_NitroModulesSpec\tOBJECT_LIBRARY\t' + dirname(cmake) + '\n';
  write(targets, target);
  const cpp = join(generated, 'jni/autolinking.cpp');
  write(cpp, 'auto module_NitroModulesSpec = NitroModulesSpec_ModuleProvider(moduleName, params);');
  const apk = ['appmodules', 'hermesvm', 'reactnative', 'NitroModules', 'NitroMmkv', 'mmkv']
    .map(lib => 'lib/arm64-v8a/lib' + lib + '.so').join('\n');
  const verify = () => checkAndroidBuild(root, native, apk);
  verify();
  for (const lib of ['libNitroMmkv', 'libmmkv']) {
    assert.throws(() => checkAndroidBuild(root, native, apk.replace(lib, 'other')), /react-native-mmkv/);
  }
  assert.throws(() => checkAndroidBuild(root, native, apk + '\nlib/arm64-v8a/libworklets.so'), /react-native-worklets/);
  assert.throws(() => checkAndroidBuild(root, native, apk.replaceAll('arm64-v8a', 'x86_64')), /JNI/);
  write(gradle, config.replace('NitroModulesPackage', 'MissingPackage'));
  assert.throws(verify, /Gradle/);
  write(gradle, config.replaceAll(root, '/private/secret'));
  assert.throws(verify, (error: unknown) => error instanceof DiagnosticError &&
    error.issue.code === 'BUILD_FAILED' && !JSON.stringify(error.issue).includes('secret'));
  write(gradle, config);
  for (const invalid of ['', target + target, target.replace('OBJECT', 'SHARED'), target.replace(root, '/other')]) {
    write(targets, invalid);
    assert.throws(verify, /CMake|JNI/);
  }
  write(targets, target);
  rmSync(cmake);
  assert.throws(verify, /Codegen/);
  write(cmake, '');
  write(cpp, '');
  assert.throws(verify, /Codegen/);
});

test('Screens and Gesture Handler require both Codegen and their own JNI entry points', () => {
  const shared = ['react_codegen_rnscreens', 'react_codegen_rngesturehandler_codegen'];
  const native = Object.fromEntries(['react-native-screens', 'react-native-gesture-handler'].map(name =>
    [name, { root: 'node_modules/' + name, version: '1', requires: [], codegen: null }]));
  const apk = ['appmodules', 'hermesvm', 'reactnative', ...shared, 'rnscreens', 'gesturehandler']
    .map(lib => 'lib/arm64-v8a/lib' + lib + '.so').join('\n');
  checkJni(apk, native, shared);
  for (const lib of [...shared, 'rnscreens', 'gesturehandler']) {
    assert.throws(() => checkJni(apk.replace('lib' + lib + '.so', 'other'), native, shared), /JNI/);
  }
});

test('the adapter preserves safe Gradle diagnostics and cancellation', async () => {
  const run = async () => { throw new Error('secret'); };
  const ctx = { project: fixtureProject('/example', 'android', 'plain'), key: 'a'.repeat(64),
    hostDir: '/host', templateDir: '/template', workDir: '/work', outDir: '/out', env: {}, run };
  await assert.rejects(androidAdapter.build(ctx), (error: unknown) => error instanceof DiagnosticError &&
    error.issue.stage === 'build' && error.issue.reason.includes('Gradle') && !error.message.includes('secret'));
  const signal = AbortSignal.abort(new Error('cancelled'));
  await assert.rejects(androidAdapter.build({ ...ctx, signal }), /cancelled/);
});

for (const host of ['managed', 'injected'] as const) {
  test(host + ' installation uses private stdin and an explicit component on the selected emulator', async () => {
    const { calls, run } = fixtureRun(async () => ({ stdout: 'Success\nStatus: ok', stderr: '' }));
    const device = 'emulator-1234';
    const connectUrl = 'rnbox://connect?port=1234&token=' + 'a'.repeat(64);
    const appId = host === 'managed' ? 'local.rnbox.host' : 'local.rnbox.injected';
    await androidAdapter.installAndConnect({
      host, device, artifact: '/path with space/app.apk', run, project: fixtureProject('/example', 'android', 'plain'),
      env: {}, templateDir: '/host', connectUrl,
    });
    assert.equal(calls.length, 3);
    for (const call of calls) {
      assert.deepEqual(call.args.slice(0, 2), ['-s', device]);
      assert.equal(call.options.sensitive, true);
      assert.doesNotMatch(JSON.stringify([call.args, call.options.env]), /token|a{64}/);
    }
    assert.equal(calls[1]?.options.input, connectUrl);
    assert.ok(calls[1]?.args.at(-1)?.includes('run-as ' + appId + ' '));
    assert.ok(calls[2]?.args.includes(appId + '/local.rnbox.host.MainActivity'));
  });
}
