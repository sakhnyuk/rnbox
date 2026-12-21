import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { launcher, expoLinks } from '../src/build/expo/link.js';
import { expoPins, expoTools } from '../src/build/expo/profile.js';
import { sourceInputs } from '../src/build/inputs.js';
import { hostManifest, inspectProject } from '../src/build/project.js';
import type { Inputs, Run } from '../src/build/types.js';
import { temp } from './fixture.js';

function fixture(t: TestContext, crypto = false) {
  const root = temp(t);
  const modules = join(root, 'node_modules');
  const app = { name: 'Example', slug: 'example', scheme: 'example', version: '1',
    ios: { bundleIdentifier: 'org.example' }, android: { package: 'org.example' },
    plugins: ['expo-router', 'expo-dev-client'] };
  const dependencies: Inputs = { ...expoPins, ...(crypto && { 'expo-crypto': '58.0.9' }) };
  const packages: Inputs = {
    ...launcher, ...Object.fromEntries(Object.entries(dependencies).filter(([name]) => name.startsWith('expo'))),
    '@expo/dom-webview': '58.0.2', '@expo/log-box': '58.0.16', 'expo-asset': '58.0.21',
    'expo-file-system': '58.0.18', 'expo-font': '58.0.12', 'expo-keep-awake': '58.0.4', 'expo-modules-core': '58.2.3',
  };
  function file(path: string, data: unknown) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(data));
  }
  file(join(root, 'app.json'), { expo: app });
  file(join(root, 'package.json'), { main: 'expo-router/entry', dependencies });
  file(join(root, 'src/app/_layout.tsx'), 'layout');
  file(join(root, 'metro.config.js'), 'metro');
  file(join(root, 'babel.config.js'), 'babel');
  file(join(modules, 'react-native/sdks/.hermesv1version'), 'hermes');
  file(join(root, 'template/android/settings.gradle'), 'settings');
  function dir(name: string) {
    return join(modules, ['expo-asset', 'expo-dev-menu'].includes(name) ? 'expo/node_modules' : '', name);
  }
  for (const [name, version] of Object.entries({ ...dependencies, ...packages, ...expoTools, metro: '0.88.2',
    '@react-native/gradle-plugin': '0.88.2', '@react-native/codegen': '0.88.2', 'hermes-compiler': '1',
    'expo-modules-macros': '0.33.0' })) {
    file(join(dir(name), 'package.json'), { name, version });
    mkdirSync(join(dir(name), 'android'));
  }
  const config = { root, reactNativePath: dir('react-native'),
    dependencies: Object.fromEntries(Object.keys(dependencies)
      .filter(name => name.startsWith('react-native-') || name === 'expo')
      .map(name => [name, { root: dir(name), name, platforms: { android: { sourceDir: join(dir(name), 'android') } } }])) };
  const resolved = Object.entries(packages).map(([packageName, packageVersion]) => ({
    packageName, packageVersion, projects: [{ sourceDir: join(dir(packageName), 'android') }],
  }));
  const duplicates: string[] = [];
  const run: Run = async (_, args) => ({
    stdout: JSON.stringify(args[1] === 'resolve' ? { modules: resolved } :
      args[1] === 'verify' ? { duplicates } : config), stderr: '',
  });
  async function inputs() {
    const { project, autolinking } = await inspectProject(root, 'android', run);
    return { ...sourceInputs(project, join(root, 'template')), autolinking };
  }
  return { root, dir, file, run, inputs, resolved, duplicates, app };
}

test('Expo inputs are relocatable, track nested modules, config and plugins, and exclude application JS', async t => {
  const a = fixture(t), b = fixture(t), extra = fixture(t, true);
  const before = await a.inputs();
  b.file(join(b.root, 'src/app/index.tsx'), 'revision 2');
  assert.deepEqual(await b.inputs(), before);
  assert.notDeepEqual(await extra.inputs(), before);
  for (const path of [join(b.dir('expo-asset'), 'android/build.gradle'), join(b.dir('expo-dev-client'), 'app.plugin.js'),
    join(b.dir('expo-dev-menu'), 'android/build.gradle'), join(b.dir('@expo/plist'), 'index.js')]) {
    b.file(path, 'changed');
    assert.notDeepEqual(await b.inputs(), before);
    rmSync(path);
  }
  b.file(join(b.root, 'app.json'), { expo: { ...b.app, scheme: 'second' } });
  assert.notDeepEqual(await b.inputs(), before);
});

test('Expo stage must match the project except for the explicitly excluded launcher packages', async t => {
  const { root, run, resolved, duplicates } = fixture(t);
  const { project, autolinking } = await inspectProject(root, 'android', run);
  assert.equal(project.componentName, 'main');
  assert.equal(project.expo?.roots['expo-asset'], 'node_modules/expo/node_modules/expo-asset');
  assert.equal(project.modules['react-native-reanimated'], '4.7.1');
  assert.deepEqual(project.native['react-native-reanimated']?.requires, ['react-native-worklets']);
  assert.deepEqual(hostManifest(project).expo?.autolinking.exclude, Object.keys(launcher));
  await assert.rejects(expoLinks(root, 'android', run, true), /outside the .*profile/);
  resolved.splice(0, Object.keys(launcher).length);
  assert.equal((await expoLinks(root, 'android', run, true)).autolinking, autolinking);
  duplicates.push('expo');
  await assert.rejects(expoLinks(root, 'android', run, true), /duplicate/);
  duplicates.pop();
  resolved[0]!.projects[0]!.sourceDir = '/outside/android';
  await assert.rejects(expoLinks(root, 'android', run, true), /outside the local installation/);
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).expo, undefined);
});

test('Expo rejects an empty native target before deriving its directory', async t => {
  const { root, resolved, run } = fixture(t);
  resolved[0]!.projects = [];
  await assert.rejects(expoLinks(root, 'android', run, false), /Missing native Expo Modules directory/);
});

test('doctor reports the Expo project once, includes Crypto and rejects unsupported flags', async t => {
  const { doctor } = await import('../src/doctor.js');
  const { root, file } = fixture(t, true);
  const probes = {
    node: () => '26.13.1', npm: () => '11.20.0', java: () => '21', sdk: () => '/sdk',
    adb: () => 'adb', devices: async () => [{ serial: 'phone', state: 'device' }],
  };
  const { checks } = await doctor({ project: root }, probes);
  assert.equal(checks.filter(c => c.name === 'project').length, 1);
  assert.ok(checks.some(c => c.name === 'expo-crypto' && c.ok && c.value === '58.0.9'));
  const path = join(root, 'package.json');
  file(path, { ...JSON.parse(readFileSync(path, 'utf8')), worklets: { staticFeatureFlags: {} } });
  const result = await doctor({ project: root }, probes);
  assert.ok(result.checks.some(c => c.name === 'project' && !c.ok));
});
