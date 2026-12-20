import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { checkExpo, expoPins, expoProject, expoTools } from '../src/build/expo/profile.js';
import { DiagnosticError } from '../src/build/diagnostics.js';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'expo-profile-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const json = (file: string, data: unknown) => writeFileSync(join(root, file), JSON.stringify(data));
  const app = { name: 'Sample', slug: 'sample', version: '1', scheme: 'sample',
    ios: { bundleIdentifier: 'org.sample' }, android: { package: 'org.sample' },
    plugins: ['expo-router', 'expo-dev-client'] };
  const pkg = { main: 'expo-router/entry', dependencies: expoPins };
  json('app.json', { expo: app });
  json('package.json', pkg);
  mkdirSync(join(root, 'src/app'), { recursive: true });
  json('src/app/_layout.tsx', '');
  json('metro.config.js', '');
  json('babel.config.js', '');
  for (const [name, version] of Object.entries({ ...expoPins, ...expoTools,
    metro: '0.87.3', '@expo/metro/node_modules/metro': '0.88.2' })) {
    mkdirSync(join(root, 'node_modules', name), { recursive: true });
    json('node_modules/' + name + '/package.json', { name: name.split('/node_modules/').at(-1), version });
  }
  return { root, app, json, pkg };
}

test('Expo resolves Metro from its own adapter and keeps the bare profile separate', t => {
  const { root, app, json, pkg } = fixture(t);
  assert.equal(expoProject(pkg), true);
  assert.equal(expoProject({ dependencies: { 'react-native': '0.88.2' } }), false);
  assert.deepEqual(checkExpo(root, 'android'), app);
  json('node_modules/@expo/metro/node_modules/metro/package.json', { version: '0.87.3' });
  assert.throws(() => checkExpo(root, 'ios'), /@expo\/metro/);
});

test('Expo rejects unknown mods, dynamic configuration, prebuild and unsupported pins before executing code', t => {
  const { root, app, json } = fixture(t);
  const check = () => checkExpo(root, 'ios');
  json('app.json', { expo: { ...app, plugins: ['expo-router', ['expo-dev-client', { secret: 'private' }]] } });
  assert.throws(check, e => e instanceof DiagnosticError && e.issue.code === 'PROJECT_INCOMPATIBLE' &&
    e.message.includes('expo.plugins[1]') && e.message.includes('expo-dev-client') && !e.message.includes('private'));
  json('app.json', { expo: { ...app, plugins: [...app.plugins, ['expo-localization', { supportsRTL: false, extra: 'private' }]] } });
  assert.throws(check, e => e instanceof DiagnosticError && e.message.includes('expo.plugins[2][1].extra') &&
    !e.message.includes('private'));
  json('app.json', { expo: { ...app, plugins: [...app.plugins, ['expo-localization', { forcesRTL: true }]] } });
  assert.throws(check, e => e instanceof DiagnosticError && e.message.includes('expo.plugins[2][1].forcesRTL'));
  json('app.json', { expo: { ...app, ios: { ...app.ios, entitlements: { key: 'private' } } } });
  assert.throws(check, e => e instanceof DiagnosticError && e.message.includes('expo.ios.entitlements') &&
    !e.message.includes('private'));
  json('app.json', { expo: app });
  json('app.config.ts', 'not executed');
  assert.throws(check, /переопределения/);
  rmSync(join(root, 'app.config.ts'));
  mkdirSync(join(root, 'ios'));
  assert.throws(check, /Нативные каталоги/);
  rmSync(join(root, 'ios'), { recursive: true });
  json('node_modules/react-native-worklets/package.json', { name: 'react-native-worklets', version: '0.14.2' });
  assert.throws(check, e => e instanceof DiagnosticError && e.issue.code === 'VERSION_MISMATCH');
});

test('Expo accepts a canonical worktree alias and validates optional crypto independently', t => {
  const { root, pkg, app, json } = fixture(t);
  const alias = join(root, 'alias');
  symlinkSync(root, alias);
  assert.deepEqual(checkExpo(alias, 'android'), app);
  json('package.json', { ...pkg, dependencies: { ...pkg.dependencies, 'expo-crypto': '58.0.9' } });
  assert.throws(() => checkExpo(root, 'ios'), /expo-crypto@58.0.9/);
  mkdirSync(join(root, 'node_modules/expo-crypto'));
  json('node_modules/expo-crypto/package.json', { name: 'expo-crypto', version: '58.0.9' });
  assert.deepEqual(checkExpo(root, 'ios'), app);
});

test('Expo rejects native overrides, missing configs and mislabeled tools', t => {
  const { root, json } = fixture(t);
  for (const key of ['EXPO_USE_PRECOMPILED_MODULES', 'EX_DEV_CLIENT_NETWORK_INSPECTOR', 'RNS_GAMMA_ENABLED',
    'EXPO_AUTOLINKING_SEARCH_PATHS', 'IS_WORKLETS_PROFILING', 'GH_EXAMPLE_APP_NAME']) {
    assert.throws(() => checkExpo(root, 'android', { [key]: '1' }), /Переопределены/);
  }
  for (const file of ['metro.config.js', 'babel.config.js']) {
    rmSync(join(root, file));
    assert.throws(() => checkExpo(root, 'ios'), new RegExp(file));
    json(file, '');
  }
  json('node_modules/@expo/plist/package.json', { name: 'other', version: expoTools['@expo/plist'] });
  assert.throws(() => checkExpo(root, 'ios'), /@expo\/plist/);
});

test('Expo artifacts preserve native RTL defaults and exclude launcher schemes', async t => {
  const { verifyAndroidManifest, verifyIOSRTL } = await import('../src/build/expo/artifact.js');
  const { root, json, app } = fixture(t);
  const scheme = 'A: android:scheme(0x01010027)="rnbox"';
  for (const supportsRTL of [true, false]) {
    json('app.json', { expo: { ...app, plugins: [...app.plugins, ['expo-localization', { supportsRTL }]] } });
    const config = checkExpo(root, 'ios');
    verifyIOSRTL(config, supportsRTL ? undefined : false);
    assert.throws(() => verifyIOSRTL(config, !supportsRTL));
    const xml = scheme + '\nA: android:supportsRtl(0x010103af)=(type 0x12)0x' + (supportsRTL ? 'ffffffff' : '0');
    verifyAndroidManifest(config, xml);
    assert.throws(() => verifyAndroidManifest(config, scheme));
    assert.throws(() => verifyAndroidManifest(config, xml + '\n' + scheme.replace('rnbox', 'exp+demo')));
  }
});
