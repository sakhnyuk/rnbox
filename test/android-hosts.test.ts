import assert from 'node:assert/strict';
import { cpSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { injectAndroid, verifyInjectedApk } from '../src/build/android/inject.js';
import { selectHost } from '../src/build/hosts.js';
import { test } from 'node:test';
import { androidAdapter } from '../src/build/android.js';
import { fixtureProject } from './build-fixture.js';
import { temp } from './fixture.js';
import { androidProject } from './android-project.js';

function context(root: string) {
  return { project: fixtureProject(root, 'android', 'plain'), env: {}, templateDir: root,
    run: async () => { throw new Error('unexpected tool invocation'); } };
}

for (const source of ['debug', 'main']) {
  test('Managed rejects manual package registration in src/' + source, async t => {
    const root = temp(t);
    const file = androidProject(root, source, 'add(CustomPackage())');
    file('app/src/' + source + '/java/org/example/CustomPackage.kt', 'package org.example\nclass CustomPackage');
    const checks = await androidAdapter.doctor(context(root));
    assert.equal(checks.find(c => c.name === 'android')?.ok, false);
    const analysis = await androidAdapter.analyze!(context(root));
    assert.equal(selectHost('auto', analysis).selected, 'injected');
    assert.equal(selectHost('managed', analysis).selected, null);
    assert.equal(selectHost('injected', analysis).selected, 'injected');
  });
}

test('only main and debug participate in the analysis, including kotlin roots', async t => {
  const root = temp(t);
  const file = androidProject(root);
  file('app/src/release/java/org/example/ReleasePackage.kt', 'class ReleasePackage');
  assert.deepEqual(await androidAdapter.analyze!(context(root)), { managed: { ok: true }, injected: { ok: true } });
  file('app/src/debug/kotlin/org/example/Other.kt', 'package org.example\nclass Other');
  const custom = await androidAdapter.analyze!(context(root));
  assert.equal(custom.managed.ok, false);
  assert.equal(custom.injected.ok, true);
  file('app/src/debug/kotlin/org/example/MainActivity.kt', 'class Shadow');
  assert.equal((await androidAdapter.analyze!(context(root))).injected.ok, false);
});

test('empty manifest, custom debug overlay, factory and source sets are refused before Gradle', async t => {
  for (const [path, value, reason] of [
    ['app/src/main/AndroidManifest.xml', '', /AndroidManifest/],
    ['app/src/debug/AndroidManifest.xml', '<manifest><application android:name=".Other"/></manifest>', /debug/],
    ['app/build.gradle', 'android { sourceSets { debug.java.srcDirs = ["secret"] } }', /source sets/],
    ['app/src/main/java/org/example/MainApplication.kt', 'package org.example\nclass MainApplication', /factory/],
    ['app/src/main/java/org/example/MainActivity.kt', 'package org.example\nclass MainActivity', /MainActivity/],
  ] as const) {
    const root = temp(t);
    androidProject(root)(path, value);
    const analysis = await androidAdapter.analyze!(context(root));
    for (const candidate of Object.values(analysis)) {
      assert.equal(candidate.ok, false);
      if (!candidate.ok) {
        assert.match(candidate.issue.reason, reason);
        assert.doesNotMatch(JSON.stringify(candidate.issue), /secret/);
      }
    }
  }
});

for (const source of ['main', 'debug']) {
  test('injection preserves factory and ordinary entries from ' + source + ' in a private copy', t => {
    const root = temp(t);
    const hostDir = temp(t);
    const file = androidProject(root, source, 'add(One())\n        add(Two())');
    file('app/src/testDebug/java/org/example/Test.kt', 'existing');
    file('app/src/testDebug/resources/app.txt', 'mine');
    const rel = 'java/org/example/MainApplication.kt';
    if (source === 'debug') file('app/src/release/' + rel, 'original release');
    cpSync(join(root, 'android'), join(hostDir, 'android'), { recursive: true });
    const read = (dir: string, path: string) => readFileSync(join(dir, 'android/app/src', path), 'utf8');
    const original = read(root, source + '/' + rel);
    injectAndroid({ ...context(root), templateDir: join(import.meta.dirname, '../../host'), host: 'injected',
      key: 'a'.repeat(64), hostDir, workDir: temp(t), outDir: temp(t) });
    assert.equal(read(root, source + '/' + rel), original);
    assert.equal(read(hostDir, 'release/' + rel), source === 'debug' ? 'original release' : original);
    assert.equal(read(hostDir, 'testDebug/resources/app.txt'), 'mine');
    assert.equal(read(hostDir, 'testDebug/resources/android.jsonl'),
      readFileSync(join(import.meta.dirname, '../../host/android/app/src/test/resources/android.jsonl'), 'utf8'));
    const app = read(hostDir, 'debug/' + rel);
    assert.match(app, /SessionServices \{ packagesForHost\(\) \}/);
    assert.match(app, /packageList = packagesForHost\(\)/);
    assert.match(app, /add\(One\(\)\)\s+add\(Two\(\)\)/);
    assert.doesNotMatch(app, /CommentPackage/);
    assert.match(read(hostDir, 'debug/AndroidManifest.xml'), /android:process=":injected"/);
    assert.doesNotMatch(read(hostDir, 'main/AndroidManifest.xml'), /rnbox/);
    assert.match(read(hostDir, 'debug/java/local/rnbox/host/Injected.kt'), /org\.example\.MainActivity/);
    assert.equal(existsSync(join(hostDir, 'android/app/src/release/java/local/rnbox')), false);
  });
}

test('entry metadata must agree and Release conflicts only prevent injection', async t => {
  const root = temp(t);
  const file = androidProject(root);
  const ctx = context(root);
  ctx.project.componentName = 'Other';
  assert.equal(selectHost('auto', await androidAdapter.analyze!(ctx)).selected, null);
  file('app/src/release/java/org/example/MainApplication.kt', 'class MainApplication');
  const result = await androidAdapter.analyze!(context(root));
  assert.equal(result.managed.ok, true);
  assert.equal(result.injected.ok, false);
});

test('APK preserves the original launcher and isolates only the RNBox Activity', () => {
  const launcher = "launchable-activity: name='org.example.MainActivity'";
  const xml = `E: application
    A: android:name="org.example.MainApplication"
    E: activity (line=42)
      A: android:name="local.rnbox.host.MainActivity"
      A: android:process=":injected"
    E: activity (line=50)
      A: android:name="org.example.MainActivity"`;
  verifyInjectedApk('org.example', launcher, xml);
  assert.throws(() => verifyInjectedApk('org.example', launcher.replace('org.example', 'local.rnbox.host'), xml));
  assert.throws(() => verifyInjectedApk('org.example', launcher, xml.replace(':injected', ':other')));
  assert.throws(() => verifyInjectedApk('org.example', launcher, xml.replace('MainApplication', 'Other')));
});

test('Android accepts fully qualified Screens restoration but rejects unrelated factories', async t => {
  const root = temp(t);
  const file = androidProject(root);
  const path = 'app/src/main/java/org/example/MainActivity.kt';
  const activity = readFileSync(join(root, 'android', path), 'utf8');
  for (const factory of ['com.swmansion.rnscreens.fragment.restoration', 'org.example']) {
    file(path, activity.replace('override fun getMainComponentName', `override fun onCreate(savedInstanceState: android.os.Bundle?) {
    supportFragmentManager.fragmentFactory = ${factory}.RNScreensFragmentFactory()
    super.onCreate(savedInstanceState)
  }
  override fun getMainComponentName`));
    const candidates = await androidAdapter.analyze!(context(root));
    assert.equal(candidates.managed.ok, factory !== 'org.example');
    assert.equal(candidates.injected.ok, factory !== 'org.example');
  }
});

for (const path of ['app/src/testDebug/java/local/rnbox/host/Test.kt', 'app/rnbox/CMakeLists.txt',
  'app/src/testDebug/resources/android.jsonl']) {
  test('Injected detects collision in ' + path, async t => {
    const root = temp(t);
    androidProject(root, 'main', '')(path, 'existing');
    const ctx = { ...context(root), templateDir: join(import.meta.dirname, '../../host') };
    assert.equal((await androidAdapter.analyze!(ctx)).injected.ok, false);
  });
}
