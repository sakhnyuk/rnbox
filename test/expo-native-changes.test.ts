import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { EMBEDDED_VERSION } from '@rnbox/client/embedded';
import { android } from '../src/embedded-setup/android.js';
import { ios } from '../src/embedded-setup/ios.js';
import { describe, subtract } from '../src/embedded-setup/changes.js';
import type { ExpoAndroidInput, ExpoIOSInput, NativeChanges } from '../src/embedded-setup/contracts.js';
import { androidSample, iosSample, linkSwiftPM } from './expo-native-fixture.js';
// Minimal OpenStep fixture with the two section anchors used by the Xcode writer.
function openStep(value: unknown): string {
  if (Array.isArray(value)) return '(\n' + value.map(openStep).join(',\n') + '\n)';
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return '{\n' + Object.entries(value).map(([name, item]) => (/^\w+$/.test(name) ? name : JSON.stringify(name)) +
    ' = ' + openStep(item) + ';').join('\n') + '\n}';
}

function args(project: string, native: ExpoAndroidInput | ExpoIOSInput): Parameters<NativeChanges>[0] {
  const policy = { capabilities: ['inspect' as const], testData: false };
  return {
    project, adapter: { native, build: 'Debug', policy, observers: [],
      js: { component: 'main', entry: 'expo-router/entry', metro: 'metro.config.js', transformer: 'worker.js', expo: native.expo } },
    installation: { version: EMBEDDED_VERSION, installationId: randomUUID(), projectRoot: project, platform: native.platform, policy },
    connection: { token: 'a'.repeat(64), serverToken: 'b'.repeat(64), port: 18475 },
  };
}

async function generate(input: Parameters<NativeChanges>[0]) {
  const { nativeChanges }: { nativeChanges: NativeChanges } =
    await import(resolve('experiments/embedded/' + input.installation.platform + '/index.mjs'));
  const changes = await nativeChanges(input);
  assert.deepEqual(await nativeChanges(input), changes);
  for (const change of changes) {
    const entry = describe(change, 0o600);
    if (change.before !== null) assert.equal(subtract(change.after, entry), change.before);
    const secret = change.path.includes('/RNBoxConnection.');
    for (const token of [input.connection.token, input.connection.serverToken, input.installation.installationId])
      assert.equal(change.after.includes(token), secret);
  }
  const { adapter } = input;
  await assert.rejects(nativeChanges({ ...input, adapter: { ...adapter, js: { ...adapter.js, component: 'Other' } } }));
  await assert.rejects(nativeChanges({ ...input, installation: { ...input.installation, projectRoot: '/wrong' } }));
  return { changes, nativeChanges };
}

for (const sdk of [58, 59] as const) {
  test('Expo ' + sdk + ' native replay does not need the original JS layout', async t => {
    const f = androidSample(t, sdk);
    const native = android(f.files, [], 'main', f.expo);
    assert.ok(native && 'expo' in native);
    const input = args(f.root, native);
    const { changes, nativeChanges } = await generate(input);
    assert.equal(changes.length, 3);
    assert.equal(changes[0]!.path, f.application);
    assert.match(changes[0]!.after, /BuildConfig.DEBUG[\s\S]+add\(Existing\(\)\)/);
    assert.ok(changes.slice(1).every(c => c.path.startsWith('android/app/src/debug/java/org/example/')));
    assert.match(changes[1]!.after, /getJSModuleName\(\) == "main"/);
    f.file(f.activity, f.read(f.activity).replace('"main"', '"other"'));
    await assert.rejects(nativeChanges(input), /INVALID_ANDROID_INPUT/);
  });
}

for (const [sdk, swift] of [[58, false], [59, false], [59, true]] as const) {
  test('Expo ' + sdk + ' scene keeps its superclass lifecycle and header with ' + (swift ? 'SwiftPM' : 'Pods'),
    { skip: process.platform !== 'darwin' }, async t => {
      const f = iosSample(t, sdk, swift);
      if (swift) linkSwiftPM(f);
      f.file(f.project, openStep(JSON.parse(f.read(f.project))).replace('objects = {',
        'objects = {\n/* Begin PBXFileReference section */\n/* Begin PBXBuildFile section */'));
      const native = ios(f.files, [], 'main', f.expo);
      assert.ok(native && 'expo' in native);
      const input = args(f.root, native);
      const { changes, nativeChanges } = await generate(input);
      const result = (path: string) => changes.find(c => c.path === path)!;
      assert.equal(changes.length, 6);
      assert.match(result(f.scene).after, /#if DEBUG[\s\S]+super.scene\([\s\S]+RNBoxEmbeddedAttach[\s\S]+RNBoxEmbeddedDetach[\s\S]+super.sceneDidDisconnect/);
      assert.match(result(f.bridgingHeader).after, /Existing.h[\s\S]+#if DEBUG\s+#import .*RNBoxEmbedded.h"\s+#endif/);
      const pbx = result(f.project);
      assert.match(pbx.after, /EXCLUDED_SOURCE_FILE_NAMES = \(\s+"\$\(inherited\)",\s+RNBoxEmbedded.mm,/);
      const { checkExpoProject } = await import(resolve('experiments/embedded/ios/index.mjs'));
      checkExpoProject(pbx.before, pbx.after, native);
      assert.throws(() => checkExpoProject(pbx.before, pbx.after.replace('RNBoxEmbedded.mm,', 'Other.mm,'), native));
      const bridge = result('ios/RNBoxEmbedded/RNBoxEmbedded.mm').after;
      assert.match(bridge, /surface.moduleName isEqualToString:@"main"/);
      // RN 0.89 owns didMoveToWindow on the component, but the proxy root still inherits it.
      const selector = /componentSelector = @selector\((\w+:?)\)/.exec(bridge)?.[1];
      assert.equal(selector, sdk === 59 ? 'willMoveToWindow:' : 'didMoveToWindow');
      assert.match(bridge, /observeMoves\(RCTViewComponentView.class, componentSelector\)/);
      assert.match(bridge, /class_getMethodImplementation\(RCTViewComponentView.class, componentSelector\) == component/);
      assert.match(bridge, /class_getMethodImplementation\(RCTSurfaceHostingProxyRootView.class, @selector\(didMoveToWindow\)\) == root/);
      assert.doesNotMatch(bridge, /class_replaceMethod|method_setImplementation|method_exchangeImplementations/);
      if (sdk === 59) {
        assert.match(bridge, /class_getMethodImplementation\(RCTTextInputComponentView.class, componentSelector\) == component/);
        assert.match(bridge, /original\(view, selector, window\)/);
      }
      f.file(f.scene, result(f.scene).after);
      await assert.rejects(nativeChanges(input), /UNSUPPORTED_IOS_INPUT/);
    });
}
