import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { control, inject, verifyInput } from './prepare.mjs';

const project = realpathSync(process.env.RELAY ?? join(homedir(), 'Code/rnbox-pilot'));
const parent = realpathSync(tmpdir());
for (const checkout of [project, realpathSync(join(import.meta.dirname, '../../..'))]) {
  assert.ok(parent !== checkout && !parent.startsWith(checkout + '/'), 'Use TMPDIR outside the checkouts');
}
const out = mkdtempSync(join(parent, 'relay-android-'));
console.log(out);
const root = join(out, 'Relay');
const android = join(root, 'android');
const build = join(android, 'app/build');
const env = {
  ...process.env,
  JAVA_HOME: process.env.JAVA_HOME ?? '/opt/homebrew/opt/openjdk@21',
  ANDROID_HOME: process.env.ANDROID_HOME ?? join(homedir(), 'Library/Android/sdk'),
};
const aapt = join(env.ANDROID_HOME, 'build-tools/37.0.0/aapt');
const gradle = ['--no-daemon', '--max-workers=2', '--console=plain', '-PreactNativeArchitectures=arm64-v8a'];

function stage(peak, cwd, command, args) {
  execFileSync('df', ['-h', out], {stdio: 'inherit'});
  execFileSync('du', ['-sh', out], {stdio: 'inherit'});
  if (env.CHECK_SPACE) execFileSync(env.CHECK_SPACE, [String(peak)], {stdio: 'inherit'});
  console.log(command, ...args);
  const start = Date.now();
  execFileSync(command, args, {env, cwd, stdio: 'inherit'});
  console.log('elapsed seconds', (Date.now() - start) / 1000);
}

function checkApk(kind) {
  const release = kind === 'release';
  const injected = kind === 'injected';
  const apk = join(out, kind + '.apk');
  copyFileSync(join(build, 'outputs/apk', release ? 'release/app-release-unsigned.apk' : 'debug/app-debug.apk'), apk);
  const dump = (...args) => execFileSync(aapt, args, {encoding: 'utf8', maxBuffer: 16 * 1024 ** 2});
  const info = dump('dump', 'badging', apk);
  const files = dump('list', apk);
  const manifest = dump('dump', 'xmltree', apk, 'AndroidManifest.xml');
  writeFileSync(join(out, kind + '.txt'), info + manifest + files);
  const id = release ? 'com.relaytasks' : 'com.relaytasks.' + kind;
  assert.ok(info.includes("package: name='" + id + "'"));
  assert.match(info, /^native-code: 'arm64-v8a'\s*$/m);
  assert.match(info, /launchable-activity: name='com.relaytasks.MainActivity'/);
  assert.equal(info.includes('application-debuggable'), !release);
  assert.ok(manifest.includes('"com.relaytasks.MainApplication"'));
  assert.equal(manifest.includes('"local.rnbox.host.MainActivity"'), injected);
  assert.equal(manifest.includes('"rnbox-injected"'), injected);
  assert.equal(/android:process[^=]*=":injected"/.test(manifest), injected);
  assert.ok(!manifest.includes('"rnbox"'));
  assert.match(files, /^lib\/arm64-v8a\/libappmodules.so$/m);
  assert.equal(files.includes('assets/index.android.bundle'), release);
  const dex = execFileSync('unzip', ['-p', apk, 'classes*.dex'], {maxBuffer: 256 * 1024 ** 2});
  for (const marker of ['Llocal/rnbox/host/', 'rnbox-connect.once', 'RNBoxDevToolsBridge', 'rnbox-injected://']) {
    assert.equal(dex.includes(marker), injected, kind + ' · ' + marker);
  }
  for (const name of ['MainApplication', 'MainActivity', 'InjectedProbe', 'InjectedProbePackage']) {
    assert.equal(dex.includes('Lcom/relaytasks/' + name + ';'), !release || name.startsWith('Main'), name);
  }
  const generated = join(build, 'generated/autolinking/src/main');
  for (const file of ['java/com/facebook/react/PackageList.java', 'jni/autolinking.cpp']) {
    const content = readFileSync(join(generated, file), 'utf8');
    const snapshot = join(out, file.split('/').at(-1));
    if (file.endsWith('.java')) {
      for (const name of ['AsyncStoragePackage', 'SafeAreaContextPackage', 'RNScreensPackage']) {
        assert.ok(content.includes(name + '()'), name);
      }
      assert.ok(!content.includes('InjectedProbe'));
    }
    if (kind === 'control') writeFileSync(snapshot, content);
    else assert.equal(content, readFileSync(snapshot, 'utf8'));
  }
  console.log(kind, id, createHash('sha256').update(readFileSync(apk)).digest('hex'));
}

try {
  control(project, root);
  stage(10, root, 'npm', ['ci', '--no-audit', '--no-fund']);
  stage(9, android, './gradlew', [...gradle, ':app:assembleDebug']);
  checkApk('control');
  inject(root);
  stage(6, android, './gradlew', [...gradle, ':app:testDebugUnitTest', ':app:assembleDebug']);
  checkApk('injected');
  cpSync(join(build, 'test-results/testDebugUnitTest'), join(out, 'tests'), {recursive: true});
  stage(5, android, './gradlew', [...gradle, ':app:assembleRelease']);
  checkApk('release');
} finally {
  verifyInput(project);
  execFileSync('du', ['-sh', out], {stdio: 'inherit'});
}
