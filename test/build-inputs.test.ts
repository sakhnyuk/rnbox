import { androidProject } from './android-project.js';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { androidAdapter } from '../src/build/android.js';
import { DiagnosticError, issueFor } from '../src/build/diagnostics.js';
import { buildProject, platformDoctor } from '../src/build/service.js';
import { HostRun } from '../src/host-run.js';
import { copySources, source, tree } from '../src/build/files.js';
import { fingerprint, stage } from '../src/build/inputs.js';
import { runner } from '../src/build/run.js';
import type { PlatformAdapter } from '../src/build/types.js';
import { project, temp } from './fixture.js';

function file(root: string, path: string, content = '') {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function fixture(t: TestContext) {
  const root = join(temp(t), 'MyProject');
  cpSync(project(t), root, { recursive: true });
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  for (const name of ['cli', 'cli-platform-android', 'cli-platform-ios']) {
    const id = '@react-native-community/' + name;
    pkg.dependencies[id] = '20.2.0';
    file(root, 'node_modules/' + id + '/package.json', JSON.stringify({ name: id, version: '20.2.0' }));
  }
  file(root, 'package.json', JSON.stringify(pkg));
  for (const name of ['@react-native/gradle-plugin', '@react-native/codegen', 'hermes-compiler']) {
    file(root, 'node_modules/' + name + '/index.js');
  }
  file(root, 'node_modules/react-native/sdks/.hermesv1version', 'test');
  file(root, 'node_modules/@react-native-community/cli/build/bin.js', `
    const root = process.cwd();
    const dependencies = {};
    for (const name of ['react-native-screens','react-native-safe-area-context','@react-native-async-storage/async-storage']) {
      const dir = root + '/node_modules/' + name;
      dependencies[name] = {root:dir,platforms:{android:{sourceDir:dir+'/android'}}};
    }
    console.log(JSON.stringify({ root, reactNativePath: root + '/node_modules/react-native', dependencies }));
  `);
  return root;
}

const adapter: PlatformAdapter = {
  platform: 'android', async fingerprint() { return { sdk: '37' }; },
  async selectDevice() { throw Error(); }, async doctor() { throw Error(); },
  async build() { throw Error(); }, async installAndConnect() { throw Error(); },
};

test('key follows native contents, codegen, tools and patches across project copies', async t => {
  const root = fixture(t);
  const copy = join(temp(t), 'copy');
  cpSync(root, copy, { recursive: true });
  const original = await fingerprint(root, adapter);
  const alias = join(dirname(root), 'myproject');
  if (existsSync(alias) && realpathSync.native(alias) === realpathSync.native(root)) {
    assert.equal((await fingerprint(alias, adapter)).key, original.key);
  }
  file(copy, 'index.js', 'changed');
  file(copy, 'android/app/build/old.apk');
  file(root, 'android/app/build/ignored.apk');
  const before = await fingerprint(root, adapter);
  assert.equal((await fingerprint(copy, adapter)).key, before.key);
  assert.notEqual((await fingerprint(root, { ...adapter, async fingerprint() { return { sdk: '38' }; } })).key, before.key);
  for (const path of ['node_modules/react-native-screens/android/native.kt', 'node_modules/react-native-screens/src/spec.ts',
    'node_modules/react-native/sdks/.hermesv1version', 'android/app/src/main/res/icon.png', 'patches/test.patch']) {
    file(copy, path, 'changed');
    assert.notEqual((await fingerprint(copy, adapter)).key, before.key, path);
    rmSync(copy, { recursive: true });
    cpSync(root, copy, { recursive: true });
  }
  const workDir = temp(t);
  const hostDir = join(workDir, 'host');
  await stage({ ...before.ctx, key: before.key, hostDir, workDir, outDir: join(workDir, 'out') }, before.inputs);
  file(hostDir, 'node_modules/react-native/modified');
  assert.equal(existsSync(join(root, 'node_modules/react-native/modified')), false);
  file(root, 'node_modules/extra/android/build.gradle');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  pkg.dependencies.extra = '1.0.0';
  file(root, 'package.json', JSON.stringify(pkg));
  await assert.rejects(fingerprint(root, adapter), /outside the autolinking profile/);
});

test('generated host rejects incompatible create before Metro and preserves the existing session', async t => {
  const root = fixture(t);
  const sdk = temp(t);
  for (const name of ['JAVA_HOME', 'ANDROID_HOME', 'RNBOX_HOME']) {
    const previous = process.env[name];
    process.env[name] = sdk;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  file(sdk, 'bin/java', '#!/bin/sh\necho openjdk 21\n');
  chmodSync(join(sdk, 'bin/java'), 0o755);
  for (const [dir, binary] of [
    ['platforms/android-37.0', 'android.jar'], ['build-tools/37.0.0', 'aapt2'], ['ndk/27.1.12297006', 'ndk-build'],
  ]) {
    file(sdk, dir + '/' + binary);
    file(sdk, dir + '/source.properties');
  }
  androidProject(root);
  const { key } = await fingerprint(root, androidAdapter);
  const run = new HostRun({
    version: 1, platform: 'android', buildKey: key, hostRunId: 'generated', capabilities: ['create'], sharedResources: [],
  }, ({ request }) => {
    const { version, op, requestId, hostRunId, sessionId, generation } = request;
    run.receive({ version, op, requestId, hostRunId, sessionId, generation, ok: true });
  });
  t.after(() => run.close());
  assert.ok((await run.execute({ op: 'create', name: 'first', project: root })).ok);
  const copy = join(temp(t), 'copy');
  cpSync(root, copy, { recursive: true });
  rmSync(join(copy, 'pid'));
  file(copy, 'node_modules/react-native-screens/android/extra.kt');
  const command = { op: 'create', name: 'second', project: copy } as const;
  const mismatch = await run.execute(command);
  assert.ok(!mismatch.ok && mismatch.error.outcome === 'rejected' && /incompatible/.test(mismatch.error.reason));
  assert.equal(existsSync(join(copy, 'pid')), false);
  assert.deepEqual(run.list().map(s => s.name), ['first']);
  rmSync(join(copy, 'node_modules/react-native-screens/android'), { recursive: true });
  assert.ok((await run.execute(command)).ok);
});

test('skip generated native outputs without skipping CLI and native sources named build', t => {
  for (const path of ['android/build', 'react-native-screens/android/build', 'ios/Pods', 'app/build',
    '@react-native/gradle-plugin/settings-plugin/build', 'build', 'ios/.xcode.env.local']) assert.ok(!source(path), path);
  for (const path of ['@react-native-community/cli/build', 'android/src/main/java/com/build']) assert.ok(source(path), path);
  const dir = temp(t);
  symlinkSync('../outside', join(dir, 'link'));
  assert.throws(() => tree(dir), /Symlink/);
  assert.throws(() => copySources(dir, join(temp(t), 'dest')), /Symlink/);
});

test('run inherits abort and hides sensitive command failures', async () => {
  const cancel = new AbortController();
  const run = runner(process.env, cancel.signal);
  await assert.rejects(run(process.execPath, ['-e', "throw Error('secret')"], { sensitive: true }),
    (error: Error) => !error.message.includes('secret'));
  const task = run(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  cancel.abort();
  await assert.rejects(task, /canceled/);
});

function storage(t: TestContext) {
  const root = fixture(t);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  for (const name of ['react-native-screens', 'react-native-safe-area-context']) delete pkg.dependencies[name];
  const nitro = 'react-native-nitro-modules', mmkv = 'react-native-mmkv';
  pkg.dependencies[nitro] = '0.37.2';
  pkg.dependencies[mmkv] = '4.3.2';
  file(root, 'package.json', JSON.stringify(pkg));
  file(root, 'node_modules/' + nitro + '/package.json', JSON.stringify({ name: nitro, version: '0.37.2',
    dependencies: { 'nitro-core': '0.37.2' }, codegenConfig: { name: 'NitroModulesSpec', jsSrcsDir: './src' } }));
  file(root, 'node_modules/nitro-core/package.json', JSON.stringify({ name: 'nitro-core', version: '0.37.2' }));
  file(root, 'node_modules/' + mmkv + '/package.json', JSON.stringify({ name: mmkv, version: '4.3.2',
    exports: { '.': './index.js' }, peerDependencies: { [nitro]: '*' } }));
  file(root, 'node_modules/@react-native-community/cli/build/bin.js', `
    const root = process.cwd(), dependencies = {};
    for (const name of Object.keys(require(root + '/package.json').dependencies)) {
      if (!['react-native-nitro-modules', 'react-native-mmkv', '@react-native-async-storage/async-storage'].includes(name)) continue;
      const dir = root + '/node_modules/' + name;
      dependencies[name] = {root:dir,platforms:{android:{sourceDir:dir+'/android'},ios:{podspecPath:dir+'/Example.podspec'}}};
    }
    console.log(JSON.stringify({ root, reactNativePath: root + '/node_modules/react-native', dependencies }));
  `);
  return { root, nitro, mmkv };
}

test('storage correctly stages Nitro, MMKV and the library outside the CLI graph', async t => {
  const { root, nitro, mmkv } = storage(t);
  for (const platform of ['android', 'ios'] as const) {
    const { ctx, key, inputs } = await fingerprint(root, { ...adapter, platform });
    assert.deepEqual(ctx.project.native[mmkv]?.requires, [nitro]);
    assert.equal(ctx.project.native[nitro]?.codegen, 'NitroModulesSpec');
    assert.ok(!Object.hasOwn(ctx.project.modules, 'nitro-core'));
    const workDir = temp(t);
    await stage({ ...ctx, key, hostDir: join(workDir, 'host'), workDir, outDir: join(workDir, 'out') }, inputs);
    file(root, 'node_modules/nitro-core/native/api.hpp', platform);
    assert.notEqual((await fingerprint(root, { ...adapter, platform })).key, key);
  }
});

function issue(code: string, message: RegExp) {
  return (error: unknown) => {
    assert.ok(error instanceof DiagnosticError);
    assert.equal(error.issue.code, code);
    assert.equal(error.issue.source, 'core');
    assert.match(error.issue.reason, message);
    assert.doesNotMatch(JSON.stringify(error), /private-value/);
    return true;
  };
}

test('custom compile-time flags are rejected before fingerprinting either target', async t => {
  const root = fixture(t);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  for (const platform of ['android', 'ios'] as const) {
    for (const key of ['reanimated', 'worklets']) {
      file(root, 'package.json', JSON.stringify({ ...pkg, [key]: { staticFeatureFlags: { 'private-value': true } } }));
      await assert.rejects(buildProject(root, { ...adapter, platform }, false),
        issue('PROJECT_INCOMPATIBLE', new RegExp(key + '\\.staticFeatureFlags')));
    }
  }
});

test('native peers must be present, declared, compatible and resolve to the same installation', async t => {
  const { root, nitro, mmkv } = storage(t);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const manifest = 'node_modules/' + mmkv + '/package.json';
  const module = JSON.parse(readFileSync(join(root, manifest), 'utf8'));
  file(root, manifest, JSON.stringify({ ...module, peerDependencies: { [nitro]: '^1.0.0' } }));
  await assert.rejects(fingerprint(root, adapter), issue('VERSION_MISMATCH', /nitro-modules/));
  file(root, manifest, JSON.stringify(module));
  const nested = 'node_modules/' + mmkv + '/node_modules/' + nitro;
  file(root, nested + '/package.json', JSON.stringify({ name: nitro, version: '0.37.2' }));
  await assert.rejects(fingerprint(root, adapter), issue('PROJECT_INCOMPATIBLE', /nitro-modules/));
  rmSync(join(root, nested), { recursive: true });
  delete pkg.dependencies[nitro];
  file(root, 'package.json', JSON.stringify(pkg));
  await assert.rejects(fingerprint(root, adapter), issue('PROJECT_INCOMPATIBLE', /nitro-modules/));
  rmSync(join(root, 'node_modules', nitro), { recursive: true });
  await assert.rejects(fingerprint(root, adapter), issue('PROJECT_INCOMPATIBLE', /nitro-modules/));
});

test('unknown transitive native packages, external specs and untrusted CLI paths are rejected', async t => {
  const { root, nitro } = storage(t);
  const path = 'node_modules/' + nitro + '/package.json';
  const pkg = JSON.parse(readFileSync(join(root, path), 'utf8'));
  file(root, path, JSON.stringify({ ...pkg, codegenConfig: { name: 'X', jsSrcsDir: '../../private-value' } }));
  await assert.rejects(fingerprint(root, adapter), issue('PROJECT_INCOMPATIBLE', /Codegen/));
  pkg.dependencies['private-value'] = '*';
  file(root, path, JSON.stringify(pkg));
  file(root, 'node_modules/private-value/package.json', '{}');
  file(root, 'node_modules/private-value/android/build.gradle');
  await assert.rejects(fingerprint(root, adapter), issue('PROJECT_INCOMPATIBLE', /outside the .*profile/));
  const cli = 'node_modules/@react-native-community/cli/build/bin.js';
  file(root, cli, readFileSync(join(root, cli), 'utf8').replace("dir+'/android'", "root+'/private-value'"));
  await assert.rejects(fingerprint(root, adapter), issue('PROJECT_INCOMPATIBLE', /autolinking/));
  file(root, cli, "console.log('private-value')");
  await assert.rejects(fingerprint(root, adapter), issue('PROJECT_INVALID', /autolinking/));
});

test('JS-only libraries stay outside the host manifest and must satisfy native peers', async t => {
  const root = fixture(t);
  const before = await fingerprint(root, adapter);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  pkg.dependencies['js-only'] = '1.0.0';
  file(root, 'package.json', JSON.stringify(pkg));
  const path = 'node_modules/js-only/package.json';
  const peer = 'react-native-screens';
  file(root, path, JSON.stringify({ peerDependencies: { [peer]: '>=3.16.0 || >=4.0.0-' } }));
  assert.equal((await fingerprint(root, adapter)).key, before.key);
  file(root, path, JSON.stringify({ peerDependencies: { [peer]: '>=5 || invalid' } }));
  await assert.rejects(fingerprint(root, adapter), issue('VERSION_MISMATCH', /screens/));
});

test('reject recursive cache paths and mismatched CLI metadata without writing to the input', async t => {
  const { root } = storage(t);
  const alias = join(temp(t), 'alias');
  symlinkSync(join(root, 'node_modules'), alias);
  const before = tree(root);
  await assert.rejects(buildProject(root, adapter, false, undefined, undefined, join(alias, 'private')),
    issue('BUILD_FAILED', /build cache/));
  const { ctx, key, inputs } = await fingerprint(root, adapter);
  const workDir = temp(t);
  const hostDir = join(workDir, 'host');
  await assert.rejects(stage({ ...ctx, key, workDir, hostDir, outDir: join(workDir, 'out'),
    async run(file, args, options) {
      const result = await ctx.run(file, args, options);
      return { ...result, stdout: result.stdout.replace('/android"', '/other"') };
    },
  }, inputs), issue('BUILD_FAILED', /Autolinking/));
  assert.deepEqual(tree(root), before);
});

test('CocoaPods outputs are rebuilt from installed Skia binaries', () => {
  assert.ok(!source('@shopify/react-native-skia/libs/ios/.version'));
  assert.ok(source('react-native-skia-apple-ios/libs/libskia.xcframework/Info.plist'));
  assert.ok(source('react-native-skia-android/libs/arm64-v8a/libskia.a'));
});

test('build reports expose the same path-free native graph on a cache hit', async t => {
  const { root, nitro, mmkv } = storage(t);
  const home = temp(t);
  let builds = 0;
  const build = () => buildProject(root, {
    ...adapter,
    async build({ outDir }) {
      builds++;
      file(outDir, 'host.apk', 'fixture');
      return { relativePath: 'host.apk', appId: 'local.rnbox.host' };
    },
  }, false, undefined, undefined, home);
  const first = await build();
  assert.equal(first.cache, 'miss');
  assert.deepEqual(first.native[mmkv], { version: '4.3.2', requires: [nitro], codegen: null });
  file(root, 'index.js', '// only JS changed');
  const next = await build();
  assert.equal(next.cache, 'hit');
  assert.deepEqual(next.native, first.native);
  assert.equal(builds, 1);
  file(root, 'node_modules/nitro-core/native/api.hpp', 'changed');
  const changed = await build();
  assert.equal(changed.cache, 'miss');
  assert.match(changed.reason, /native.nitro-core/);
  assert.equal(builds, 2);
});

test('host selection stages an isolated native copy, partitions the cache and never retries another mode', async t => {
  const root = fixture(t);
  const home = temp(t);
  const native = 'android/app/src/debug/java/Example.kt';
  file(root, native, 'custom');
  for (const path of ['android/app/build/old.apk', 'android/local.properties', 'android/.env', '.env', 'ios/Podfile']) {
    file(root, path, 'private');
  }
  const before = tree(root);
  const built: string[] = [];
  const dual: PlatformAdapter = {
    ...adapter, adapterVersion: 'android-1',
    async analyze(ctx) {
      assert.equal(ctx.host, undefined);
      return { managed: { ok: true }, injected: { ok: true } };
    },
    async build({ hostDir, host, outDir }) {
      built.push(host!);
      if (host === 'injected') {
        assert.equal(readFileSync(join(hostDir, native), 'utf8'), readFileSync(join(root, native), 'utf8'));
        for (const path of ['android/app/build/old.apk', 'android/local.properties', 'android/.env', '.env', 'ios/Podfile']) {
          assert.equal(existsSync(join(hostDir, path)), false);
        }
        file(hostDir, native, 'written only in copy');
      } else assert.equal(existsSync(join(hostDir, native)), false);
      file(outDir, 'host.apk', 'fixture');
      return { relativePath: 'host.apk', appId: host === 'managed' ? 'local.rnbox.host' : 'local.rnbox.injected' };
    },
  };
  const build = (request: 'auto' | 'managed' | 'injected', chosen = dual) =>
    buildProject(root, chosen, false, undefined, undefined, home, request);
  const first = await build('auto');
  assert.equal(first.host.selected, 'managed');
  assert.equal((await build('managed')).cache, 'hit');
  const nativeBuild = await build('injected');
  assert.notEqual(first.key, nativeBuild.key);
  assert.equal(nativeBuild.cache, 'miss');
  assert.equal(nativeBuild.host.reason, 'explicit');
  assert.deepEqual(tree(root), before);
  file(root, 'index.js', 'JS only');
  assert.equal((await build('injected')).cache, 'hit');
  assert.deepEqual(built, ['managed', 'injected']);
  file(root, native, 'revision 2');
  const changed = await build('injected');
  assert.notEqual(changed.key, nativeBuild.key);
  assert.notEqual((await build('injected', { ...dual, adapterVersion: 'android-2' })).key, changed.key);
  const fail = { ...dual, async build() { built.push('failed'); throw new Error('private'); } };
  await assert.rejects(build('auto', fail), error => error instanceof DiagnosticError &&
    error.issue.code === 'BUILD_FAILED' && error.host?.selected === 'managed' && !String(error).includes('private'));
  assert.deepEqual(built, ['managed', 'injected', 'injected', 'injected', 'failed']);
});

test('create checks against the running injected host even when auto would choose managed', async t => {
  const root = fixture(t);
  file(root, 'android/app/src/main/AndroidManifest.xml');
  const dual: PlatformAdapter = {
    ...adapter, async analyze() { return { managed: { ok: true }, injected: { ok: true } }; },
  };
  // The adapter registry returns this object. Isolate this test from platform tools.
  const previous = androidAdapter.analyze;
  androidAdapter.analyze = dual.analyze!;
  t.after(() => {
    if (previous) androidAdapter.analyze = previous;
    else delete androidAdapter.analyze;
  });
  t.mock.method(androidAdapter, 'fingerprint', dual.fingerprint);
  const { key } = await fingerprint(root, androidAdapter, undefined, 'injected');
  assert.notEqual((await fingerprint(root, androidAdapter)).key, key);
  const run = new HostRun({
    version: 1, platform: 'android', buildKey: key, hostRunId: 'injected', capabilities: ['create'], sharedResources: [],
  }, ({ request }) => {
    const { version, op, requestId, hostRunId, sessionId, generation } = request;
    run.receive({ version, op, requestId, hostRunId, sessionId, generation, ok: true });
  }, undefined, undefined, undefined, 'injected');
  t.after(() => run.close());
  assert.ok((await run.execute({ op: 'create', name: 'first', project: root })).ok);
  file(root, 'android/app/src/debug/java/Extra.kt');
  const rejected = await run.execute({ op: 'create', name: 'incompatible', project: root });
  assert.ok(!rejected.ok && rejected.error.outcome === 'rejected');
  assert.deepEqual(run.list().map(x => x.name), ['first']);
});

test('npm lock must match the physical installation, including nested Metro and native packages', async t => {
  const root = fixture(t);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const nested = 'node_modules/@react-native/community-cli-plugin/node_modules/metro';
  const packages: Record<string, { version: string }> = { [nested]: { version: '0.87.3' } };
  for (const [name, version] of Object.entries<string>({ ...pkg.dependencies,
    '@react-native/codegen': '0.88.2',
    '@react-native/gradle-plugin': '0.88.2', 'hermes-compiler': '1.0.0' })) {
    packages['node_modules/' + name] = { version };
    const path = 'node_modules/' + name + '/package.json';
    if (!existsSync(join(root, path))) file(root, path, JSON.stringify({ name, version }));
  }
  file(root, nested + '/package.json', JSON.stringify({ name: 'metro', version: '0.87.3' }));
  const lock = () => file(root, 'package-lock.json', JSON.stringify({ lockfileVersion: 3, packages }));
  lock();
  await fingerprint(root, adapter);
  for (const name of ['node_modules/react-native', 'node_modules/react-native-screens', nested]) {
    const saved = packages[name]!;
    packages[name] = { version: 'private-input' };
    lock();
    await assert.rejects(fingerprint(root, adapter), error => error instanceof DiagnosticError &&
      error.issue.code === 'VERSION_MISMATCH' && /package-lock/.test(error.issue.reason) &&
      !JSON.stringify(error).includes('private-input'));
    packages[name] = saved;
  }
});

test('iOS doctor, build and start agree on structural refusals and injected source inputs', async t => {
  const { root } = storage(t);
  const home = temp(t);
  const issue = issueFor('ios', 'project', 'PROJECT_INCOMPATIBLE', 'Manual module', 'Use Injected.');
  const keep = ['ios/App/AppDelegate.swift', 'ios/Podfile.lock', 'ios/.xcode.env', '.xcode.env'];
  const ignore = ['ios/.xcode.env.local', 'ios/Pods/a.mm', 'ios/build/output', 'ios/key.p12', '.npmrc'];
  for (const path of [...keep, ...ignore]) file(root, path, path);
  const before = tree(root);
  const ios: PlatformAdapter = {
    ...adapter, platform: 'ios', adapterVersion: 'ios-1',
    async analyze() { return { managed: { ok: false, issue }, injected: { ok: true } }; },
    async doctor(ctx) { return [{ name: 'configuration', ok: true, value: ctx.host! }]; },
    async build(ctx) {
      assert.equal(ctx.host, 'injected');
      for (const name of keep) assert.equal(readFileSync(join(ctx.hostDir, name), 'utf8'), name);
      for (const name of ignore) assert.equal(existsSync(join(ctx.hostDir, name)), false);
      file(ctx.outDir, 'Host.app/binary', 'test');
      return { relativePath: 'Host.app', appId: 'local.rnbox.injected' };
    },
  };
  const refused = await platformDoctor(root, ios, undefined, 'managed');
  assert.equal(refused.ok, false);
  assert.equal(refused.host?.reason, 'unsupported');
  for (const start of [true, false]) {
    await assert.rejects(buildProject(root, ios, start, undefined, undefined, home, 'managed'), error => {
      assert.ok(error instanceof DiagnosticError);
      assert.deepEqual(error.host, refused.host);
      assert.deepEqual(error.issue, issue);
      return true;
    });
  }
  const report = await platformDoctor(root, ios);
  assert.equal(report.host?.reason, 'native-required');
  assert.deepEqual(report.checks.at(-1), { name: 'configuration', ok: true, value: 'injected' });
  const built = await buildProject(root, ios, false, undefined, undefined, home);
  assert.deepEqual(built.host, report.host);
  assert.equal(built.adapterVersion, report.adapterVersion);
  assert.deepEqual(tree(root), before);
  for (const name of ignore) file(root, name, 'changed');
  assert.equal((await buildProject(root, ios, false, undefined, undefined, home, 'injected')).cache, 'hit');
  file(root, 'ios/.xcode.env', 'changed');
  assert.notEqual((await fingerprint(root, ios)).key, built.key);
  symlinkSync(join(home, 'builds'), join(root, 'ios/external'));
  await assert.rejects(fingerprint(root, ios), /Symlink/);
});

test('auto surfaces the injected blocker when managed requires native code', async t => {
  const root = fixture(t);
  const issue = issueFor('android', 'project', 'PROJECT_INCOMPATIBLE', 'Manual package', 'Try injected');
  const blocker = { ...issue, reason: 'Source conflict', hint: 'Remove duplicate' };
  await assert.rejects(fingerprint(root, { ...adapter, async analyze() {
    return { managed: { ok: false, issue }, injected: { ok: false, issue: blocker } };
  } }), e => e instanceof DiagnosticError && e.issue.reason === blocker.reason && e.issue.hint === blocker.hint && !!e.host);
});
