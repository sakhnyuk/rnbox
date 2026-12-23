import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import type { ExpoProfile } from '../src/embedded-setup/contracts.js';
import { Files } from '../src/embedded-setup/project.js';
import { androidProject } from './android-project.js';
import { writeIOSProject } from './ios-project-fixture.js';

export function sample(t: TestContext, sdk: 58 | 59, swift = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'expo-native-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (path: string, data: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), data);
  };
  const read = (path: string) => readFileSync(join(root, path), 'utf8');
  const expo: ExpoProfile = { sdk, reactNative: sdk === 58 ? '0.88.2' : '0.89.1',
    androidPackage: 'org.example', iosBundleIdentifier: 'example.app', ...(sdk === 59 && { useCocoaPods: !swift }) };
  file('app.json', JSON.stringify({ expo: {} }));
  file('metro.config.js', 'throw Error("Do not load Metro during replay")');
  return { root, file, read, expo, files: new Files(root) };
}

export function androidSample(t: TestContext, sdk: 58 | 59) {
  const f = sample(t, sdk);
  const write = androidProject(f.root, 'main', 'add(Existing())');
  write('settings.gradle', `plugins { id("expo-autolinking-settings") }
ex.autolinkLibrariesFromCommand(expoAutolinking.rnConfigCommand)
expoAutolinking.useExpoModules()
expoAutolinking.useExpoVersionCatalog()
include ':app'`);
  write('build.gradle', 'apply plugin: "expo-root-project"\napply plugin: "com.facebook.react.rootproject"');
  write('app/build.gradle', `apply plugin: "com.android.application"
apply plugin: "com.facebook.react"
react {
  entryFile = file(["node", "-e", "require('expo/scripts/resolveAppEntry')", projectRoot, "android", "absolute"].execute(null, rootDir).text.trim())
  bundleCommand = "export:embed"
  autolinkLibrariesWithApp()
}
android {
  ndkVersion rootProject.ext.ndkVersion
  buildToolsVersion rootProject.ext.buildToolsVersion
  compileSdk rootProject.ext.compileSdkVersion
  namespace 'org.example'
  defaultConfig {
    applicationId 'org.example'
    targetSdkVersion rootProject.ext.targetSdkVersion
  }
  buildTypes { debug {} release {} }
}
dependencies { if (hermesEnabled.toBoolean()) { implementation("com.facebook.react:hermes-android") } }`);
  write('app/src/debug/AndroidManifest.xml', `<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    xmlns:tools="http://schemas.android.com/tools">
    <uses-permission android:name="android.permission.SYSTEM_ALERT_WINDOW"/>
    <application android:usesCleartextTraffic="true" tools:targetApi="28" tools:replace="android:usesCleartextTraffic" />
  </manifest>`);
  const base = 'android/app/src/main/java/org/example/';
  const application = base + 'MainApplication.kt';
  const activity = base + 'MainActivity.kt';
  f.file(application, f.read(application).replace('class MainApplication', 'import expo.modules.ExpoReactHostFactory\nclass MainApplication')
    .replace('getDefaultReactHost', 'ExpoReactHostFactory.getDefaultReactHost')
    .replace('loadReactNative(this)', 'loadReactNative(this)\n    ApplicationLifecycleDispatcher.onApplicationCreate(this)'));
  f.file(activity, `package org.example
import expo.modules.ReactActivityDelegateWrapper
class MainActivity : ReactActivity() {
  override fun getMainComponentName(): String = "main"
  override fun createReactActivityDelegate(): ReactActivityDelegate {
    return ReactActivityDelegateWrapper(this, BuildConfig.IS_NEW_ARCHITECTURE_ENABLED,
      object : DefaultReactActivityDelegate(this, mainComponentName${sdk === 58 ? ', fabricEnabled' : ''}){})
  }
}`);
  return { ...f, application, activity };
}

export function iosSample(t: TestContext, sdk: 58 | 59, swift = false) {
  const f = sample(t, sdk, swift);
  writeIOSProject(f.root);
  const { file, read } = f;
  const project = 'ios/App.xcodeproj/project.pbxproj';
  const scene = 'ios/App/SceneDelegate.swift';
  const appDelegate = 'ios/App/AppDelegate.swift';
  const bridgingHeader = 'ios/App/App-Bridging-Header.h';
  file(scene, 'internal import Expo\n@objc(SceneDelegate)\nclass SceneDelegate: ExpoAppSceneDelegate {\n  // Keep this extension point.\n}\n');
  file(appDelegate, `internal import Expo
import React
import ReactAppDependencyProvider
@main
class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {
  var window: UIWindow?
  var reactNativeDelegate: ExpoReactNativeFactoryDelegate?
  var reactNativeFactory: RCTReactNativeFactory?
  public override func application(_ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
    let delegate = ReactNativeDelegate()
    let factory = ExpoReactNativeFactory(delegate: delegate)
    delegate.dependencyProvider = RCTAppDependencyProvider()
    reactNativeDelegate = delegate
    reactNativeFactory = factory
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
}
class ReactNativeDelegate: ExpoReactNativeFactoryDelegate {
  override func bundleURL() -> URL? {
#if DEBUG
    return RCTBundleURLProvider.sharedSettings().jsBundleURL(forBundleRoot: ".expo/.virtual-metro-entry")
#else
    return Bundle.main.url(forResource: "main", withExtension: "jsbundle")
#endif
  }
}`);
  file(bridgingHeader, '#import "Existing.h"\n');
  file('ios/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme', `<Scheme><LaunchAction buildConfiguration="Debug">
    <BuildableReference BlueprintIdentifier="app" BlueprintName="App" ReferencedContainer="container:App.xcodeproj"/>
    </LaunchAction></Scheme>`);
  rmSync(join(f.root, 'ios/Podfile.lock'));
  file('ios/Podfile.properties.json', '{"expo.jsEngine":"hermes"}');
  file('ios/Podfile', `target 'App' do
  use_expo_modules!
  config = use_native_modules!(config_command)
  use_react_native!(
    :hermes_enabled => podfile_properties['expo.jsEngine'] == nil || podfile_properties['expo.jsEngine'] == 'hermes',
  )
end`);
  const pbx = JSON.parse(read(project));
  pbx.rootObject = 'project';
  const o = pbx.objects;
  Object.assign(o, {
    project: { isa: 'PBXProject', targets: ['app'], mainGroup: 'group', buildConfigurationList: 'projectConfigs' },
    group: { isa: 'PBXGroup', children: ['refAppDelegate.swift', 'refSceneDelegate.swift', 'header'] },
    header: { isa: 'PBXFileReference', path: bridgingHeader.slice(4), sourceTree: '<group>' },
    projectConfigs: { isa: 'XCConfigurationList', buildConfigurations: ['dev', 'prod'] },
    dev: { isa: 'XCBuildConfiguration', name: 'Debug', buildSettings: { GCC_PREPROCESSOR_DEFINITIONS: ['DEBUG=1', '$(inherited)'] } },
    prod: { isa: 'XCBuildConfiguration', name: 'Release', buildSettings: {} },
    frameworks: { isa: 'PBXFrameworksBuildPhase', files: [] },
  });
  o.app.buildPhases.push('frameworks');
  for (const config of [o.debug, o.release]) config.buildSettings.SWIFT_OBJC_BRIDGING_HEADER = bridgingHeader.slice(4);
  function save() { file(project, JSON.stringify(pbx)); }
  save();
  return { ...f, project, scene, appDelegate, bridgingHeader, o, save };
}

export function linkSwiftPM(f: ReturnType<typeof iosSample>) {
  const { o, file } = f;
  const path = 'ReactNativeSPM/ReactNativeSPM.xcconfig';
  o.config = { isa: 'PBXFileReference', path, sourceTree: 'SOURCE_ROOT' };
  o.debug.baseConfigurationReference = o.release.baseConfigurationReference = 'config';
  file('ios/' + path, `RN_SPM_FLAVOR = release
RN_SPM_FLAVOR[config=Debug] = debug
SWIFT_ACTIVE_COMPILATION_CONDITIONS[config=Debug] = $(inherited) DEBUG
RN_SPM_FLAVOR[config=Release] = release
OTHER_LDFLAGS = $(inherited) "$(RN_SPM_REACT_BINARY)" "$(RN_SPM_HERMES_BINARY)"`);
  for (const fileName of [
    'generated/ios/ReactAppDependencyProvider/RCTAppDependencyProvider.mm',
    'generated/ios/ReactCodegen/RCTModuleProviders.mm',
    'generated/autolinking/AutolinkedAggregate/AutolinkedAggregate.swift',
    'generated/autolinking/expo/ExpoModulesProvider.swift',
    'xcframeworks/ReactHeadersTarget/empty.c',
    'xcframeworks/ReactNativeHeaders.xcframework/Info.plist',
    'xcframeworks/ReactNativeDependenciesHeaders.xcframework/Info.plist',
  ]) file('ios/build/' + fileName, '// Generated');
  o.app.packageProductDependencies = [];
  o.project.packageReferences = [];
  for (const [relativePath, products] of Object.entries({
    'build/xcframeworks': ['ReactHeaders', 'ReactNativeHeaders', 'ReactNativeDependenciesHeaders'],
    'build/generated/autolinking': ['Autolinked'],
    'build/generated/ios': ['ReactCodegen', 'ReactAppDependencyProvider'],
  })) {
    const id = 'pkg' + o.project.packageReferences.length;
    o[id] = { isa: 'XCLocalSwiftPackageReference', relativePath };
    o.project.packageReferences.push(id);
    const libraries = products.map(name => '.library(name: "' + name + '", targets: ["' + name + '"])');
    file('ios/' + relativePath + '/Package.swift', 'let package = Package(products: [' + libraries.join(',') + '])');
    for (const productName of products) {
      o[productName] = { isa: 'XCSwiftPackageProductDependency', package: id, productName };
      o.app.packageProductDependencies.push(productName);
      o['build' + productName] = { isa: 'PBXBuildFile', productRef: productName };
      o.frameworks.files.push('build' + productName);
    }
  }
  f.save();
}
