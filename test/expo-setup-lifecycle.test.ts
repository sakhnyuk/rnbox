import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { after, test } from 'node:test';
import { expoFixture } from './expo-setup-fixture.js';

// Substitute only the other track's native discovery and writer. Exercise real
// planner, Metro generation, journal, registration, plugin and inverse writes.
const application = 'android/app/src/main/java/org/example/app/MainApplication.kt';
const debug = 'android/app/src/debug/java';
const output = debug + '/org/example/app/';
const hooks = registerHooks({
  load(url, context, next) {
    if (url.endsWith('/dist/src/embedded-setup/android.js')) return { format: 'module', shortCircuit: true, source: `
      export function android(files, checks, component, expo) {
        if (!expo || !files.exists('${application}') || files.read('${application}').includes('RNBoxEmbedded')) return;
        return { platform: 'android', module: 'android/app', application: '${application}', activity: 'MainActivity.kt',
          applicationId: 'org.example.app', namespace: 'org.example.app', packageList: 'PackageList.apply',
          debugSources: '${debug}', expo, inputs: ['android/gradle.properties'] };
      }
    ` };
    if (url.endsWith('/experiments/embedded/android/index.mjs')) return { format: 'module', shortCircuit: true, source: `
      import { readFileSync } from 'node:fs';
      export async function nativeChanges({ project, adapter, installation, connection }) {
        const path = adapter.native.application;
        const before = readFileSync(project + '/' + path, 'utf8');
        return [{path, before, after: before + '// RNBoxEmbedded\\n'},
          {path: '${output}RNBoxEmbedded.kt', before: null, after: 'bridge'},
          {path: '${output}RNBoxConnection.kt', before: null, after: JSON.stringify([installation.installationId, connection])}];
      }
    ` };
    if (url.endsWith('/dist/src/embedded-setup/ios.js')) return { format: 'module', shortCircuit: true, source: `
      export function ios(files, checks, component, expo) {
        if (!expo || !files.exists('ios/Example.xcodeproj/project.pbxproj')) return;
        const ready = files.exists('ios/linkage');
        const manager = expo.useCocoaPods ? {manager: 'cocoapods', workspace: 'ios/Example.xcworkspace',
          pods: ready ? 'installed' : 'pending'} : {manager: 'swiftpm', resolution: ready ? 'resolved' : 'pending'};
        return { platform: 'ios', project: 'ios/Example.xcodeproj', target: 'Example', targetId: 'APP',
          scheme: 'Example', bundleId: 'org.example.app', plist: 'ios/Example/Info.plist', appDelegate: 'ios/Example/AppDelegate.swift',
          scene: 'ios/Example/SceneDelegate.swift', bridgingHeader: 'ios/Example/Example-Bridging-Header.h',
          entry: 'ExpoAppSceneDelegate', expo, inputs: ['ios/linkage'], ...manager };
      }
    ` };
    if (url.endsWith('/experiments/embedded/ios/index.mjs')) return { format: 'module', shortCircuit: true, source: `
      import { readFileSync } from 'node:fs';
      const block = '// RNBoxEmbedded\\n';
      export function checkExpoProject(before, after) {
        if (after !== before + block) throw Error('invalid location');
      }
      export async function nativeChanges({ project, adapter: { native }, installation, connection }) {
        return [...[native.project + '/project.pbxproj', native.scene, native.bridgingHeader].map(path => {
          const before = readFileSync(project + '/' + path, 'utf8');
          return {path, before, after: before + block};
        }), ...['RNBoxEmbedded.h', 'RNBoxEmbedded.mm', 'RNBoxConnection.h'].map(name => ({
          path: 'ios/RNBoxEmbedded/' + name, before: null,
          after: name.includes('Connection') ? JSON.stringify([installation.installationId, connection]) : 'bridge'
        }))];
      }
    ` };
    return next(url, context);
  },
});
after(() => hooks.deregister());
const { analyzeEmbedded, planEmbedded, expoPluginPath, setupCommand } = await import('../src/embedded-setup/index.js');
const { prepare } = await import('../src/embedded-setup/changes.js');
const { apply, remove } = await import('../src/embedded-setup/lifecycle.js');
const { Store } = await import('../src/embedded-setup/storage.js');

test('Expo installation survives clean generation with the same credentials and reversible changes', async t => {
  const { root, read, file } = expoFixture(t);
  const home = mkdtempSync(join(tmpdir(), 'expo-home-'));
  const prior = process.env.RNBOX_HOME;
  process.env.RNBOX_HOME = home;
  t.after(() => {
    if (prior) process.env.RNBOX_HOME = prior;
    else delete process.env.RNBOX_HOME;
    rmSync(home, { recursive: true, force: true });
  });
  file(application, 'class Application\n');
  file('android/gradle.properties', 'hermesEnabled=true\n');
  file('node_modules/expo/config-plugins.js', 'exports.withFinalizedMod = (config, [platform, action]) => ({...config, platform, action})');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  const before = read('app.json');
  const request = { platform: 'android' as const, operations: ['inspect' as const] };
  const plan = planEmbedded(await analyzeEmbedded({ project: root }), request);
  const { digest, files } = await prepare(root, plan, 14887);
  assert.ok(files.some(f => f.path === expoPluginPath));
  const options = { request, port: 14887, digest, networkFile: undefined, device: undefined };
  const result = await apply(root, options, {});
  const config = JSON.parse(read('app.json')).expo;
  const registered = config.plugins;
  const plugin = createRequire(import.meta.url)(join(root, expoPluginPath))(config);
  assert.deepEqual(plugin.plugins, JSON.parse(before).expo.plugins);
  assert.equal(registered.at(-1), './' + expoPluginPath);
  assert.equal(plugin.platform, 'android');
  const run = () => plugin.action({ modRequest: { projectRoot: root, platform: 'android' } });
  const secret = output + 'RNBoxConnection.kt';
  const credentials = read(secret);
  assert.equal(git('check-ignore', secret).trim(), secret);
  assert.equal(git('ls-files', '--cached', secret), '');
  for (const item of files.filter(f => f.path !== secret))
    for (const value of [result.targetId, JSON.parse(credentials)[1].token, JSON.parse(credentials)[1].serverToken, root])
      assert.ok(!read(item.path).includes(value));
  const journal = new Store(root).path;
  const state = () => JSON.parse(readFileSync(journal, 'utf8'));
  const original = readFileSync(journal, 'utf8');
  const printed = t.mock.method(console, 'log', () => {});
  assert.equal(await setupCommand(['doctor', '--project', root, '--json']), 0);
  printed.mock.restore();
  const report = JSON.parse(String(printed.mock.calls[0]!.arguments[0]));
  assert.equal(report.js?.expo?.sdk, 59);
  assert.equal(report.active[0].targetId, result.targetId);
  assert.equal(readFileSync(journal, 'utf8'), original);
  await run();
  assert.equal((await apply(root, options, {})).changed, false);
  rmSync(join(root, 'android'), { recursive: true });
  file(application, 'class Regenerated\n');
  file('android/gradle.properties', 'hermesEnabled=true\n');
  file(secret, 'historically tracked');
  git('add', '-f', secret);
  rmSync(join(root, secret));
  await assert.rejects(run);
  assert.throws(() => read(secret));
  git('rm', '-q', '--cached', '-f', secret);
  const save = Store.prototype.save;
  const fault = t.mock.method(Store.prototype, 'save', function(this: InstanceType<typeof Store>, journal: Parameters<typeof save>[0]) {
    save.call(this, journal);
    if (journal.expo?.replaying === 2) throw Error('simulated interruption');
  });
  await assert.rejects(run);
  fault.mock.restore();
  assert.equal(state().expo.replaying, 2);
  await run();
  assert.equal(read(secret), credentials);
  assert.equal((await apply(root, options, {})).targetId, result.targetId);
  file(application, read(application) + '// user\n');
  await assert.rejects(run);
  await assert.rejects(apply(root, options, {}));
  assert.ok(!JSON.stringify(state()).includes(JSON.parse(credentials)[1].token));
  await remove(root, result.targetId);
  assert.equal(read(application), 'class Regenerated\n// user\n');
  assert.equal(read('app.json'), before);
  assert.throws(() => read('metro.config.js'));
  assert.throws(() => read(secret));
});

test('dynamic config restores a regenerated project from apply or remove without a plugin', async t => {
  const { root, read, file } = expoFixture(t);
  const home = mkdtempSync(join(tmpdir(), 'expo-home-'));
  const prior = process.env.RNBOX_HOME;
  process.env.RNBOX_HOME = home;
  t.after(() => {
    if (prior) process.env.RNBOX_HOME = prior;
    else delete process.env.RNBOX_HOME;
    rmSync(home, { recursive: true, force: true });
  });
  const config = 'throw Error("Do not evaluate app config")';
  const metro = 'module.exports = require("custom-config");\n';
  const app = read('app.json');
  file('app.config.ts', config);
  file('metro.config.js', metro);
  const generate = (source: string) => {
    rmSync(join(root, 'android'), { recursive: true, force: true });
    file(application, source);
    file('android/gradle.properties', 'hermesEnabled=true\n');
  };
  generate('class Application\n');
  const request = { platform: 'android' as const, operations: ['inspect' as const] };
  const { digest, files } = await prepare(root, planEmbedded(await analyzeEmbedded({ project: root }), request), 14887);
  assert.ok(!files.some(f => f.path === expoPluginPath || f.path === 'app.json'));
  const options = { request, port: 14887, digest, networkFile: undefined, device: undefined };
  const { targetId } = await apply(root, options, {});
  const secret = output + 'RNBoxConnection.kt';
  const credentials = read(secret);
  assert.equal((await apply(root, options, {})).changed, false);
  generate('class Regenerated\n');
  const restored = await apply(root, options, {});
  assert.deepEqual([restored.targetId, restored.changed], [targetId, true]);
  assert.equal(read(secret), credentials);
  assert.ok(read(application).startsWith('class Regenerated\n// RNBoxEmbedded'));
  // Losing one of the generated files is a conflict, not a regeneration.
  rmSync(join(root, output + 'RNBoxEmbedded.kt'));
  await assert.rejects(apply(root, options, {}));
  generate('class Again\n');
  await remove(root, targetId);
  assert.equal(read(application), 'class Again\n');
  assert.equal(read('metro.config.js'), metro);
  assert.equal(read('app.config.ts'), config);
  assert.equal(read('app.json'), app);
  assert.throws(() => read(secret));
});

for (const sdk of [58, 59] as const) test('Expo iOS ' + sdk + ' validates dependency rewrites before accepting a new generation', async t => {
  const { root, read, file } = expoFixture(t, sdk);
  const home = mkdtempSync(join(tmpdir(), 'expo-home-'));
  const prior = process.env.RNBOX_HOME;
  process.env.RNBOX_HOME = home;
  t.after(() => {
    if (prior) process.env.RNBOX_HOME = prior;
    else delete process.env.RNBOX_HOME;
    rmSync(home, { recursive: true, force: true });
  });
  const pbx = 'ios/Example.xcodeproj/project.pbxproj';
  const header = 'ios/Example/Example-Bridging-Header.h';
  const metro = "const {getDefaultConfig} = require('expo/metro-config'); module.exports = getDefaultConfig(__dirname);";
  file('metro.config.js', metro);
  file('node_modules/expo/config-plugins.js', 'exports.withFinalizedMod = (_, [platform, action]) => action');
  const generate = () => {
    file(pbx, 'app target\n');
    chmodSync(join(root, pbx), 0o644);
    file(header, '// user header\n');
    file('ios/Example/SceneDelegate.swift', '// user scene\n');
  };
  generate();
  const request = { platform: 'ios' as const, operations: ['inspect' as const, 'owners' as const] };
  const plan = async () => planEmbedded(await analyzeEmbedded({ project: root }), request);
  await assert.rejects(prepare(root, await plan(), 14887), { code: sdk === 58 ? 'PODS_REQUIRED' : 'SWIFTPM_REQUIRED' });
  file('ios/linkage', 'ready');
  const { digest } = await prepare(root, await plan(), 14887);
  const options = { request, port: 14887, digest, networkFile: undefined, device: undefined };
  const { targetId } = await apply(root, options, {});
  rmSync(join(root, 'ios'), { recursive: true });
  generate();
  const plugin = createRequire(import.meta.url)(join(root, expoPluginPath))({});
  await plugin({ modRequest: { projectRoot: root, platform: 'ios' } });
  await assert.rejects(apply(root, options, {}));
  file('ios/linkage', 'resolved');
  chmodSync(join(root, pbx), 0o600);
  file(pbx, '// RNBoxEmbedded\napp target\n');
  await assert.rejects(apply(root, options, {}));
  file(pbx, 'app target with dependencies\n// RNBoxEmbedded\n');
  chmodSync(join(root, pbx), 0o666);
  await assert.rejects(apply(root, options, {}));
  chmodSync(join(root, pbx), 0o600);
  assert.equal((await apply(root, options, {})).changed, false);
  chmodSync(join(root, pbx), 0o644);
  await assert.rejects(apply(root, options, {}));
  chmodSync(join(root, pbx), 0o600);
  file('ios/linkage', 'unexpected');
  await assert.rejects(apply(root, options, {}));
  if (sdk === 59) {
    // Remove immediately after dependency installation, without another apply.
    rmSync(join(root, 'ios'), { recursive: true });
    generate();
    await plugin({ modRequest: { projectRoot: root, platform: 'ios' } });
    file('ios/linkage', 'resolved');
    file(pbx, 'app target with dependencies\n// RNBoxEmbedded\n');
    chmodSync(join(root, pbx), 0o600);
  }
  file(header, read(header) + '// additional import\n');
  await remove(root, targetId);
  assert.equal(read(pbx), 'app target with dependencies\n');
  assert.equal(statSync(join(root, pbx)).mode & 0o777, 0o600);
  assert.equal(read(header), '// user header\n// additional import\n');
  assert.equal(read('metro.config.js'), metro);
});
