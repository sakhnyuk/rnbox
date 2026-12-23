import assert from 'node:assert/strict';
import { lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { analyzeEmbedded, planEmbedded, type Report } from '../src/embedded-setup/index.js';
import { fixture } from './emb-setup-fixture.js';

function blocked(report: Report, platform: 'ios' | 'android' = 'android') {
  const plan = planEmbedded(report, { platform, operations: ['press', 'owners'] });
  assert.equal(plan.state, 'blocked');
  assert.ok(plan.blockers.length);
  assert.deepEqual(plan.changes, []);
  assert.equal(plan.adapter, undefined);
}

test('entry follows the registered name and leaves component structure to the app', async t => {
  const { root, file, read } = fixture(t);
  const original = read('index.js');
  const component = async () => (await analyzeEmbedded({ project: root })).js?.component;
  for (const source of [
    original.replace('./Example', '@app/root/Example'),
    "import './polyfills';\nimport {AppRegistry} from 'react-native';\n// AppRegistry.registerComponent('Old', () => Old);\n" +
      "AppRegistry.registerHeadlessTask('Sync', () => sync);\nAppRegistry.registerComponent('Example', () => withProviders(Example));",
  ]) {
    file('index.js', source);
    assert.equal(await component(), 'Example');
  }
  for (const source of ["import './register';", original + "\nAppRegistry.registerComponent('Second', () => Second)"]) {
    file('index.js', source);
    blocked(await analyzeEmbedded({ project: root }));
  }
  // The native entry points still have to mount the registered component.
  file('index.js', original.replace('registerComponent(component', "registerComponent('Other'"));
  blocked(await analyzeEmbedded({ project: root }));
  blocked(await analyzeEmbedded({ project: root }), 'ios');
});

test('native and platform-specific entry points cannot shadow index.js', async t => {
  const { root, file } = fixture(t);
  for (const name of ['index.native.js', 'index.ios.tsx', 'index.android.tsx', 'index.native.jsx', 'index.android.ts']) {
    file(name, '');
    blocked(await analyzeEmbedded({ project: root }));
    rmSync(join(root, name));
  }
});

test('Debug manifest allows network settings, rejects alternate application and activity', async t => {
  const { root, file } = fixture(t);
  const overlay = (attributes: string, children = '') => file('android/app/src/debug/AndroidManifest.xml',
    `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
       <application ${attributes}>${children}</application></manifest>`);
  overlay('android:usesCleartextTraffic="true"');
  assert.ok((await analyzeEmbedded({ project: root })).android.input);
  overlay('android:name=".Special"');
  blocked(await analyzeEmbedded({ project: root }));
  overlay('', '<activity android:name=".Special"/>');
  blocked(await analyzeEmbedded({ project: root }));
});

function snapshot(root: string) {
  return readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map(path => {
    const file = join(root, path);
    const stat = lstatSync(file);
    return [path, stat.mode, stat.mtimeMs, stat.isFile() ? readFileSync(file) : null];
  });
}

test('read-only analysis never evaluates config or includes source text in errors', async t => {
  const { root, file, read } = fixture(t);
  const marker = 'PRIVATE_EXAMPLE_7337';
  file('metro.config.js', read('metro.config.js') +
    "\nrequire('node:fs').writeFileSync(__dirname+'/side-effect', '" + marker + "')");
  const before = snapshot(root);
  const report = await analyzeEmbedded({ project: root });
  assert.deepEqual(await analyzeEmbedded({ project: root }), report);
  assert.ok(report.js);
  assert.ok(!JSON.stringify(report).includes(marker));
  assert.deepEqual(snapshot(root), before);
});

test('Metro version comes from RN community plugin even when root version matches', async t => {
  const { root, file } = fixture(t);
  file('node_modules/@react-native/community-cli-plugin/node_modules/metro/package.json',
    JSON.stringify({ name: 'metro', version: '0.89.0' }));
  const report = await analyzeEmbedded({ project: root });
  assert.equal(report.checks.find(c => c.name === 'metro')?.state, 'limited');
  blocked(report);
});

test('custom Metro and Babel settings stay with the project, a missing dependency does not', async t => {
  const { root, file, read } = fixture(t);
  file('babel.config.js', "module.exports = api => ({ presets: [preset(api)], plugins: ['custom'] })");
  file('metro.config.js', read('metro.config.js').replace('options={}', "options={transformer:{babelTransformerPath:'custom'}}"));
  assert.ok((await analyzeEmbedded({ project: root })).android.input);
  rmSync(join(root, 'node_modules/react'), { recursive: true });
  file('metro.config.js', 'export default {}');
  const report = await analyzeEmbedded({ project: root });
  assert.deepEqual(report.checks.filter(c => c.state === 'limited').map(c => c.name), ['react', 'transformer']);
  blocked(report);
});

test('patch releases and source specifiers match while other release lines stay blocked', async t => {
  const { root, file, read } = fixture(t);
  const pkg = JSON.parse(read('package.json'));
  Object.assign(pkg.dependencies, { 'react-native': '~0.88.0', 'custom-native-module': 'workspace:*' });
  file('package.json', JSON.stringify(pkg));
  const manifest = JSON.parse(read('node_modules/react-native/package.json'));
  const install = (version: string) => {
    file('node_modules/react-native/package.json', JSON.stringify({ ...manifest, version }));
    const lock = 'ios/Podfile.lock';
    file(lock, read(lock).replace(/(- React-(?:Core|Fabric) \()[^)]*/g, '$1' + version));
  };
  install('0.88.5');
  const report = await analyzeEmbedded({ project: root });
  assert.ok(report.android.input && report.ios.input, JSON.stringify(report.ios.checks));
  pkg.dependencies['react-native'] = '*';
  file('package.json', JSON.stringify(pkg));
  install('0.87.0');
  blocked(await analyzeEmbedded({ project: root }));
});

test('template bundle identifier may derive from the product name', async t => {
  const { root, file, read, project } = fixture(t);
  const config = JSON.parse(read(project));
  for (const id of ['debug', 'release'])
    config.objects[id].buildSettings.PRODUCT_BUNDLE_IDENTIFIER = 'org.reactjs.native.example.$(PRODUCT_NAME:rfc1034identifier)';
  file(project, JSON.stringify(config));
  assert.ok((await analyzeEmbedded({ project: root })).ios.input);
  config.objects.debug.buildSettings.PRODUCT_BUNDLE_IDENTIFIER = config.objects.release.buildSettings.PRODUCT_BUNDLE_IDENTIFIER = '$(UNKNOWN)';
  file(project, JSON.stringify(config));
  blocked(await analyzeEmbedded({ project: root }), 'ios');
});

test('unverified OS does not affect the other platform', async t => {
  const { root, file, read, scheme } = fixture(t);
  file(scheme, read(scheme).replace('Identifier="app"', 'Identifier="other"'));
  let report = await analyzeEmbedded({ project: root });
  assert.ok(report.android.input);
  blocked(report, 'ios');
  file(scheme, read(scheme).replace('Identifier="other"', 'Identifier="app"'));
  file('android/gradle.properties', 'hermesEnabled=false\nnewArchEnabled=false');
  report = await analyzeEmbedded({ project: root });
  assert.ok(report.ios.input);
  blocked(report);
});

test('multiple Xcode applications, conflicting PackageList and scene ambiguity fail closed', async t => {
  const { root, file, read, application, project } = fixture(t);
  const original = read(project);
  const config = JSON.parse(original);
  config.objects.second = config.objects.app;
  file(project, JSON.stringify(config));
  file(application, read(application) + '\nval extra = PackageList(this)');
  const report = await analyzeEmbedded({ project: root });
  blocked(report);
  blocked(report, 'ios');
  file(project, original);
  file('ios/App/Info.plist', read('ios/App/Info.plist').replace('MultipleScenes":false', 'MultipleScenes":true'));
  blocked(await analyzeEmbedded({ project: root }), 'ios');
});

test('App.tsx is distinct from app.json on case-insensitive volumes', async t => {
  const { root, file, read } = fixture(t);
  file('index.js', read('index.js').replace('./Example', './App'));
  file('App.tsx', 'export default () => null');
  assert.ok((await analyzeEmbedded({ project: root })).js);
});

test('Xcode overrides cannot disable Hermes or enable DEBUG in Release', async t => {
  const { root, file, read, project } = fixture(t);
  const config = JSON.parse(read(project));
  config.objects.debug.buildSettings.USE_HERMES = 'false';
  file(project, JSON.stringify(config));
  blocked(await analyzeEmbedded({ project: root }), 'ios');
  delete config.objects.debug.buildSettings.USE_HERMES;
  config.objects.release.buildSettings.SWIFT_ACTIVE_COMPILATION_CONDITIONS = '$(inherited) DEBUG';
  file(project, JSON.stringify(config));
  blocked(await analyzeEmbedded({ project: root }), 'ios');
});

test('uninstalled direct app dependency prevents a candidate even outside the RN checklist', async t => {
  const { root } = fixture(t);
  rmSync(join(root, 'node_modules/custom-native-module'), { recursive: true });
  blocked(await analyzeEmbedded({ project: root }));
});
