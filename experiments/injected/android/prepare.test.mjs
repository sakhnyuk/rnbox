import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { adaptApplication, control, inject, verifyInput } from './prepare.mjs';

const project = process.env.RELAY ?? join(homedir(), 'Code/rnbox-pilot');
const read = file => readFileSync(file, 'utf8');

test('control owns registration, the session factory preserves all manual packages', t => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const copy = join(dir, 'Relay');
  assert.throws(() => control(project, dir), /EEXIST/);
  assert.throws(() => verifyInput(import.meta.dirname), /Unexpected Relay revision/);
  control(project, copy);
  const app = 'android/app/src/';
  const relay = 'java/com/relaytasks/';
  const debug = join(copy, app, 'debug');
  const application = join(debug, relay, 'MainApplication.kt');
  const probe = join(debug, relay, 'InjectedProbe.kt');
  const before = read(probe);
  const source = read(application);
  const addition = 'add(ExtraPackage())';
  assert.match(source, /add\(InjectedProbePackage\(\)\)/);
  assert.throws(() => adaptApplication(source.replace('getDefaultReactHost(', 'otherFactory(')));
  assert.throws(() => adaptApplication(source + source));
  writeFileSync(application, source.replace('// Packages', addition + '\n          // Packages'));
  inject(copy);
  assert.throws(() => inject(copy));
  const after = read(application);
  assert.equal(read(probe), before);
  assert.ok(after.includes(addition));
  assert.equal(after.split('add(InjectedProbePackage())').length, 2);
  assert.match(after, /packageList = packagesForHost\(\)/);
  assert.match(after, /if \(sessions\) sessionHosts.current else ordinaryHost/);
  const host = join(debug, 'java/local/rnbox/host');
  const runtime = read(join(host, 'AndroidRuntime.kt'));
  assert.match(runtime, /packagesForHost\(\).withSessionStorage/);
  assert.doesNotMatch(runtime, /InjectedProbe|ExtraPackage|PackageList\(/);
  const window = read(join(host, 'MainActivity.kt'));
  assert.match(window, /class MainActivity : com.relaytasks.MainActivity/);
  assert.match(window, /intent.takeRequest\(cacheDir\)\s+super.onCreate\(null\)/);
  assert.match(window, /intent.takeRequest\(cacheDir\)\s+super.onNewIntent\(intent\)/);
  const manifest = read(join(debug, 'AndroidManifest.xml'));
  assert.match(manifest, /android:scheme="rnbox-injected"/);
  assert.doesNotMatch(manifest, /android:scheme="rnbox"/);
  for (const file of ['MainApplication.kt', 'MainActivity.kt']) {
    assert.equal(read(join(copy, app, 'release', relay, file)), read(join(project, app, 'main', relay, file)));
  }
  for (const file of ['index.js', 'android/settings.gradle', app + 'main/AndroidManifest.xml',
    app + 'main/res/values/strings.xml', app + 'debug/res/xml/network_security_config.xml']) {
    assert.equal(read(join(copy, file)), read(join(project, file)));
  }
  verifyInput(project);
});
