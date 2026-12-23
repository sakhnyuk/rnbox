import assert from 'node:assert/strict';
import { test } from 'node:test';
import { android } from '../src/embedded-setup/android.js';
import { ios } from '../src/embedded-setup/ios.js';
import type { Check } from '../src/embedded-setup/contracts.js';
import { androidSample, iosSample, linkSwiftPM, sample } from './expo-native-fixture.js';

for (const sdk of [58, 59] as const) {
  test('Expo ' + sdk + ' recognizes the Android host and checks the SDK-specific wrapper', t => {
    const f = androidSample(t, sdk);
    const discover = () => android(f.files, [], 'main', f.expo);
    const result = discover();
    assert.ok(result && 'expo' in result);
    assert.equal(result.application, f.application);
    assert.deepEqual(result.inputs, [...new Set(result.inputs)].sort());
    assert.ok(result.inputs.includes(f.activity));
    assert.equal(android(f.files, [], 'main'), undefined);
    assert.equal(android(f.files, [], 'main', { ...f.expo, androidPackage: 'other.app' }), undefined);
    for (const [path, from, to] of [
      [f.activity, 'mainComponentName', sdk === 59 ? 'mainComponentName, fabricEnabled' : 'other'],
      [f.application, 'ExpoReactHostFactory.', ''],
      [f.application, 'add(Existing())', 'clear()'],
      ['android/app/build.gradle', 'resolveAppEntry', 'other'],
      ['android/app/build.gradle', 'debug {}', 'debug {} staging {}'],
      ['android/app/build.gradle', 'release {}', 'release { debuggable true }'],
      ['android/app/build.gradle', 'android {', 'android { sourceSets {}'],
      ['android/gradle.properties', 'hermesEnabled=true', 'hermesEnabled=false'],
      ['android/app/src/debug/AndroidManifest.xml', '<application', '<activity android:name="Other"/><application'],
    ] as const) {
      const original = f.read(path);
      f.file(path, original.replace(from, to));
      assert.equal(discover(), undefined, from);
      f.file(path, original);
    }
  });

  test('Expo ' + sdk + ' checks the iOS target and preserves the existing header before Pods', t => {
    const f = iosSample(t, sdk);
    const discover = () => ios(f.files, [], 'main', f.expo);
    const input = discover();
    assert.ok(input && 'manager' in input && input.manager === 'cocoapods');
    assert.equal(input.pods, 'pending');
    assert.equal(input.bridgingHeader, f.bridgingHeader);
    assert.equal(input.workspace, 'ios/App.xcworkspace');
    assert.ok(input.inputs.includes('ios/Pods/Manifest.lock'));
    assert.equal(ios(f.files, [], 'main', { ...f.expo, iosBundleIdentifier: 'other.app' }), undefined);
    for (const [path, from, to] of [
      [f.appDelegate, 'ExpoReactNativeFactory(delegate:', 'UnknownFactory(delegate:'],
      [f.scene, 'ExpoAppSceneDelegate', 'OtherSceneDelegate'],
      [f.scene, '// Keep', 'override func sceneDidDisconnect(_ scene: UIScene) {} // Keep'],
      ['ios/Podfile.properties.json', 'hermes', 'jsc'],
    ] as const) {
      const original = f.read(path);
      f.file(path, original.replace(from, to));
      assert.equal(discover(), undefined, from);
      f.file(path, original);
    }
    f.o.release.buildSettings.OTHER_SWIFT_FLAGS = '-DDEBUG';
    f.save();
    assert.equal(discover(), undefined);
    delete f.o.release.buildSettings.OTHER_SWIFT_FLAGS;
    f.o.sources.files.pop();
    f.save();
    assert.equal(discover(), undefined);
  });
}

test('iOS accepts config plugin additions and inherited target settings', t => {
  const f = iosSample(t, 58);
  const discover = () => ios(f.files, [], 'main', f.expo);
  // Expo generates this target list. DEBUG=1 comes from the project level.
  f.o.debug.buildSettings.GCC_PREPROCESSOR_DEFINITIONS = ['$(inherited)', 'FB_SONARKIT_ENABLED=1'];
  f.save();
  assert.ok(discover());
  f.o.debug.buildSettings.GCC_PREPROCESSOR_DEFINITIONS = ['FB_SONARKIT_ENABLED=1'];
  f.save();
  assert.equal(discover(), undefined);
  delete f.o.debug.buildSettings.GCC_PREPROCESSOR_DEFINITIONS;
  f.o.prod.buildSettings.GCC_PREPROCESSOR_DEFINITIONS = ['DEBUG=1'];
  f.o.release.buildSettings.GCC_PREPROCESSOR_DEFINITIONS = ['$(inherited)'];
  f.save();
  assert.equal(discover(), undefined);
  delete f.o.prod.buildSettings.GCC_PREPROCESSOR_DEFINITIONS;
  f.save();
  const original = f.read(f.appDelegate);
  const scene = f.read(f.scene);
  f.file(f.scene, 'import Analytics\n' + scene.replace('// Keep', 'func sceneDidBecomeActive(_ scene: UIScene) {}\n  // Keep'));
  f.file(f.appDelegate, original.replace('let delegate = R', 'FirebaseApp.configure()\n#if DEBUG\n    Tools.start()\n#endif\n    let delegate = R')
    .replace('return super', 'Maps.provide("key")\n    return super'));
  assert.ok(discover());
  for (const [from, to] of [
    ['reactNativeFactory = factory', 'if enabled { reactNativeFactory = factory }'],
    ['let factory =', '#if CUSTOM\n#endif\n    let factory ='],
    ['return super', 'reactNativeFactory = factory\n    return super'],
    ['return super', 'startReactNative()\n    return super'],
  ] as const) {
    f.file(f.appDelegate, original.replace(from, to));
    assert.equal(discover(), undefined, to);
  }
});

test('Android accepts Gradle scripts applied by Expo config plugins', t => {
  const f = androidSample(t, 58);
  const path = 'android/app/build.gradle';
  f.file(path, f.read(path).replace('android {', 'apply from: new File("upload.gradle")\nandroid {'));
  assert.ok(android(f.files, [], 'main', f.expo));
});

test('SwiftPM distinguishes the finalized mod from resolved local packages and rejects foreign linkage', t => {
  const f = iosSample(t, 59, true);
  const discover = () => ios(f.files, [], 'main', f.expo);
  const pending = discover();
  assert.ok(pending && 'manager' in pending && pending.manager === 'swiftpm');
  assert.equal(pending.resolution, 'pending');
  linkSwiftPM(f);
  const input = discover();
  assert.ok(input && 'manager' in input && input.manager === 'swiftpm');
  assert.equal(input.resolution, 'resolved');
  assert.equal(input.workspace, undefined);
  assert.ok(input.inputs.includes('ios/build/generated/ios/Package.swift'));
  assert.equal(ios(f.files, [], 'main', { ...f.expo, useCocoaPods: true }), undefined);
  f.o.ReactCodegen.package = 'pkg0';
  f.save();
  assert.equal(discover(), undefined);
  f.o.ReactCodegen.package = 'pkg2';
  f.o.frameworks.files.pop();
  f.save();
  assert.equal(discover(), undefined);
});

test('missing generated projects give an explicit prebuild check', t => {
  const f = sample(t, 59);
  for (const discover of [android, ios]) {
    const checks: Check[] = [];
    assert.equal(discover(f.files, checks, 'main', f.expo), undefined);
    assert.ok(checks.some(c => c.state === 'limited' && c.hint?.includes('prebuild')));
  }
});

test('CocoaPods readiness requires the active target, workspace and matching sandbox', t => {
  const f = iosSample(t, 58);
  const discover = () => ios(f.files, [], 'main', f.expo);
  const lock = 'PODS:\n  - Expo (58.1.4):\n  - React-Core (0.88.2):\n  - React-Fabric (0.88.2):\n  - hermes-engine (260318099.0.5):\n';
  f.file('ios/Podfile.lock', lock);
  f.file('ios/Pods/Manifest.lock', 'old');
  assert.equal(discover()?.pods, 'drift');
  f.file('ios/Pods/Manifest.lock', lock);
  assert.equal(discover()?.pods, 'pending');
  f.file('ios/App.xcworkspace/contents.xcworkspacedata',
    '<Workspace><FileRef location="group:App.xcodeproj"/><FileRef location="group:Pods/Pods.xcodeproj"/></Workspace>');
  assert.equal(discover(), undefined);
  const { o } = f;
  o.pods = { isa: 'PBXGroup', path: 'Pods', children: [] };
  o.dev.buildSettings.SWIFT_ACTIVE_COMPILATION_CONDITIONS = '$(inherited) DEBUG';
  for (const config of ['debug', 'release']) {
    const id = config + 'Pods';
    o.pods.children.push(id);
    o[config].baseConfigurationReference = id;
    o[id] = { isa: 'PBXFileReference', sourceTree: '<group>', path: 'Target Support Files/Pods-App/Pods-App.' + config + '.xcconfig' };
  }
  o.lib = { isa: 'PBXFileReference', path: 'libPods-App.a', sourceTree: 'BUILT_PRODUCTS_DIR' };
  o.link = { isa: 'PBXBuildFile', fileRef: 'lib' };
  o.frameworks.files.push('link');
  f.save();
  assert.equal(discover(), undefined);
  f.file('ios/Pods/Pods.xcodeproj/project.pbxproj', '{}');
  for (const config of ['debug', 'release']) {
    f.file('ios/Pods/Target Support Files/Pods-App/Pods-App.' + config + '.xcconfig', '// Generated');
  }
  assert.equal(discover()?.pods, 'installed');
  o.lib.path = 'libPods-Other.a';
  f.save();
  assert.equal(discover(), undefined);
});

test('SwiftPM rejects contradictory artifacts, missing libraries and Release debug overrides', t => {
  const f = iosSample(t, 59, true);
  const discover = () => ios(f.files, [], 'main', f.expo);
  linkSwiftPM(f);
  const config = 'ios/ReactNativeSPM/ReactNativeSPM.xcconfig';
  const manifest = 'ios/build/generated/ios/Package.swift';
  for (const [path, replacement] of [
    [manifest, f.read(manifest).replace('ReactCodegen', 'Other')],
    [config, f.read(config) + '\nSWIFT_ACTIVE_COMPILATION_CONDITIONS[config=Release] = DEBUG'],
  ] as const) {
    const original = f.read(path);
    f.file(path, replacement);
    assert.equal(discover(), undefined);
    f.file(path, original);
  }
  f.file('ios/Podfile.lock', 'PODS:');
  assert.equal(discover(), undefined);
});

test('SwiftPM cannot report resolved after the local targets are deleted', t => {
  const f = iosSample(t, 59, true);
  linkSwiftPM(f);
  const verify = () => ios(f.files, [], 'main', f.expo);
  assert.ok(verify());
  f.file('ios/build/generated/ios/ReactAppDependencyProvider/RCTAppDependencyProvider.mm', '');
  assert.equal(verify(), undefined);
});
