import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeEmbedded, planEmbedded } from '../src/embedded-setup/index.js';
import { expoFixture } from './expo-setup-fixture.js';

for (const sdk of [58, 59] as const) test('Expo ' + sdk + ' recognizes Router defaults without running project code', async t => {
  const { root: project, file, dependencies } = expoFixture(t, sdk);
  for (const configured of [false, true]) {
    if (configured) {
      file('metro.config.js', "const {getDefaultConfig} = require('expo/metro-config');\nconst config=getDefaultConfig(__dirname); module.exports=config;");
      file('babel.config.js', "module.exports = function(api) { api.cache(true); return {presets: ['babel-preset-expo'],}; };");
    }
    const report = await analyzeEmbedded({ project });
    assert.equal(report.js?.expo?.sdk, sdk, JSON.stringify(report.checks));
    assert.equal(report.js.expo.reactNative, dependencies['react-native']);
    assert.equal(report.js.component, 'main');
    for (const platform of ['android', 'ios'] as const) {
      const plan = planEmbedded(report, { platform, operations: ['inspect'] });
      assert.equal(plan.state, 'blocked');
      assert.ok(plan.blockers.some(c => c.name === 'prebuild'));
    }
  }
});

for (const [path, source] of [
  ['app.config.ts', 'throw Error("private")'], ['metro.config.js', 'module.exports = require("private")'],
  ['babel.config.cjs', 'throw Error("private")'], ['.babelrc', '{}'],
  ['node_modules/expo-router/entry.js', 'require("private")'], ['app.json', '{"expo":{},"expo":{}}'],
  ['node_modules/react-native/package.json', '{"name":"react-native","version":"0.88.2"}'],
] as const) test('Expo rejects conflicting input ' + path, async t => {
  const { root: project, file } = expoFixture(t);
  file(path, source);
  const report = await analyzeEmbedded({ project });
  assert.equal(report.js, undefined);
  assert.doesNotMatch(JSON.stringify(report), /private/);
});

test('Expo plan registers a local plugin and Metro even without observers, never edits Router', async t => {
  const { root: project } = expoFixture(t);
  const report = await analyzeEmbedded({ project });
  report.android.checks = [];
  report.android.input = { platform: 'android', module: 'android/app', namespace: 'org.example.app',
    applicationId: 'org.example.app', application: 'MainApplication.kt', activity: 'MainActivity.kt', debugSources: 'debug',
    packageList: 'PackageList.apply', expo: report.js!.expo!, inputs: [] };
  const plan = planEmbedded(report, { platform: 'android', operations: ['inspect'] });
  assert.equal(plan.state, 'candidate');
  const paths = plan.changes.map(c => c.path);
  for (const path of ['metro.config.js', 'app.json', '.rnbox/embedded/expo-plugin.cjs']) assert.ok(paths.includes(path));
  assert.ok(!paths.includes('expo-router/entry'));
});

test('Expo plugin registration is reversible for missing, empty and populated lists with later app edits', async () => {
  const { registration } = await import('../src/embedded-setup/expo-project.js');
  const { describe, subtract } = await import('../src/embedded-setup/changes.js');
  for (const plugins of [undefined, [], ['expo-router', ['another', { plugins: [']', '"'] }]]]) {
    const before = JSON.stringify({ expo: { name: 'Example', slug: 'example', plugins } }, null, 2);
    const { after } = registration(before);
    assert.throws(() => registration(after));
    const item = describe({ path: 'app.json', before, after }, 0o644);
    assert.equal(subtract(after, item), before);
    const edited = JSON.parse(after);
    edited.expo.name = 'Edited';
    edited.expo.plugins.push('added');
    const restored = JSON.parse(subtract(JSON.stringify(edited, null, 2), item));
    assert.equal(restored.expo.name, 'Edited');
    assert.deepEqual(restored.expo.plugins, [...plugins ?? [], 'added']);
    assert.throws(() => subtract(after.replace('expo-plugin.cjs', 'replacement.cjs'), item));
  }
});

test('Expo blocks extended network tracing and preserves the ordinary XHR policy', async t => {
  const { traceFixture } = await import('./emb-contract-trace-fixture.js');
  const { relayPolicy } = await import('./emb-contract-network-fixture.js');
  const { root: project } = expoFixture(t);
  const report = await analyzeEmbedded({ project });
  report.android.checks = [];
  report.android.input = { platform: 'android', module: 'android/app', namespace: 'org.example.app',
    applicationId: 'org.example.app', application: 'MainApplication.kt', activity: 'MainActivity.kt', debugSources: 'debug',
    packageList: 'PackageList.apply', expo: report.js!.expo!, inputs: [] };
  const request = { platform: 'android' as const, operations: ['network' as const] };
  const networkInspector = relayPolicy('android');
  const plan = planEmbedded(report, { ...request, networkInspector });
  assert.deepEqual(plan.adapter?.policy.networkInspector, networkInspector);
  const trace = traceFixture('android').config.installation.policy.networkInspector!;
  const unsupported = planEmbedded(report, { ...request, networkInspector: trace });
  assert.equal(unsupported.state, 'blocked');
  assert.ok(unsupported.blockers.some(item => item.name === 'trace'));
});
