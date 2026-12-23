import type { Check, ExpoIOSDependencies, ExpoIOSInput, ExpoProfile, IOSInput } from './contracts.js';
import type { XcodeProject } from './ios.js';
import { checked, type Files, one, requireMatch } from './project.js';

type Objects = XcodeProject['objects'];
type XcodeObject = Objects[string];
type Target = Pick<IOSInput, 'project' | 'targetId' | 'target'>;
const swiftConfig = 'ReactNativeSPM/ReactNativeSPM.xcconfig';
const lockPath = 'ios/Podfile.lock';
const manifestPath = 'ios/Pods/Manifest.lock';
const packages = new Map([
  ['build/xcframeworks', ['ReactHeaders', 'ReactNativeHeaders', 'ReactNativeDependenciesHeaders']],
  ['build/generated/autolinking', ['Autolinked']],
  ['build/generated/ios', ['ReactCodegen', 'ReactAppDependencyProvider']],
]);

function configs(objects: Objects, owner: XcodeObject) {
  const values = objects[owner.buildConfigurationList!]?.buildConfigurations?.map(id => objects[id]!);
  requireMatch(values && values.every(v => v.isa === 'XCBuildConfiguration') &&
    values.map(v => v.name).sort().join(',') === 'Debug,Release');
  return values;
}

function targetFor(files: Files, expo: ExpoProfile, parse: (source: string) => XcodeProject) {
  const project = 'ios/' + one(files.list('ios').filter(p => p.endsWith('.xcodeproj')));
  const { objects, rootObject } = parse(files.read(project + '/project.pbxproj'));
  const root = objects[rootObject!]!;
  requireMatch(root.isa === 'PBXProject' && objects[root.mainGroup!]?.isa === 'PBXGroup');
  const [targetId, app] = one(Object.entries(objects).filter(([, o]) =>
    o.isa === 'PBXNativeTarget' && o.productType === 'com.apple.product-type.application'));
  const target = app.name;
  requireMatch(target && /^[A-Za-z_]\w*$/.test(target) && /^[\w-]+$/.test(targetId) && root.targets?.includes(targetId));
  const phases = app.buildPhases!.map(id => objects[id]!);
  const sources = one(phases.filter(p => p.isa === 'PBXSourcesBuildPhase'));
  // Adding a source or excluding it in a configuration must affect the app alone.
  for (const other of Object.values(objects)) {
    if (other === app || other.isa !== 'PBXNativeTarget') continue;
    requireMatch(other.buildConfigurationList !== app.buildConfigurationList &&
      !other.buildPhases?.some(id => objects[id] === sources));
  }
  const configsForApp = configs(objects, app);
  const inherited = configs(objects, root);
  const bundleId = configsForApp[0]!.buildSettings!.PRODUCT_BUNDLE_IDENTIFIER;
  requireMatch(typeof bundleId === 'string' && /^[\w.-]+$/.test(bundleId) &&
    (!expo.iosBundleIdentifier || expo.iosBundleIdentifier === bundleId));
  const sensitive = new Set(['SWIFT_OBJC_BRIDGING_HEADER', 'SWIFT_ACTIVE_COMPILATION_CONDITIONS',
    'GCC_PREPROCESSOR_DEFINITIONS', 'OTHER_SWIFT_FLAGS', 'OTHER_CFLAGS', 'OTHER_CPLUSPLUSFLAGS',
    'PRODUCT_BUNDLE_IDENTIFIER', 'INFOPLIST_FILE', 'USE_HERMES']);
  const header = target + '/' + target + '-Bridging-Header.h';
  const info = target + '/Info.plist';
  for (const c of configsForApp) {
    const parent = one(inherited.filter(p => p.name === c.name));
    const settings = { ...parent.buildSettings, ...c.buildSettings };
    requireMatch(settings.PRODUCT_BUNDLE_IDENTIFIER === bundleId && settings.INFOPLIST_FILE === info &&
      settings.SWIFT_OBJC_BRIDGING_HEADER === header && !parent.baseConfigurationReference);
    for (const level of [parent.buildSettings!, c.buildSettings!]) {
      requireMatch(!Object.keys(level).some(key => /^(?:EXCLUDED|INCLUDED)_SOURCE_FILE_NAMES/.test(key) ||
        (key.includes('[') && sensitive.has(key.split('[')[0]!))));
      const flags = [level.OTHER_SWIFT_FLAGS, level.OTHER_CFLAGS, level.OTHER_CPLUSPLUSFLAGS].flat().join(' ');
      requireMatch(!/(?:^|\s)-[DU]\s*DEBUG\b/.test(flags));
      if (level.USE_HERMES !== undefined) requireMatch(['true', 'YES', '1'].includes(String(level.USE_HERMES)));
    }
    const debug = c.name === 'Debug';
    // A target list normally extends the project list through $(inherited).
    const expand = (key: string) => [c.buildSettings![key] ?? '$(inherited)'].flat().join(' ')
      .replaceAll('$(inherited)', [parent.buildSettings![key] ?? ''].flat().join(' '));
    const definitions = expand('GCC_PREPROCESSOR_DEFINITIONS');
    requireMatch(/\bDEBUG=1(?!\S)/.test(definitions) === debug);
    if (!debug) requireMatch(!/\bDEBUG\b/.test(definitions + ' ' + expand('SWIFT_ACTIVE_COMPILATION_CONDITIONS')));
  }
  function path(name: string, source: boolean) {
    const [id, ref] = one(Object.entries(objects).filter(([, o]) => o.isa === 'PBXFileReference' && o.path === target + '/' + name));
    requireMatch(ref.sourceTree === '<group>');
    let group = id;
    const seen = new Set<string>();
    while (group !== root.mainGroup) {
      requireMatch(!seen.has(group));
      seen.add(group);
      const [parent, owner] = one(Object.entries(objects).filter(([, o]) => o.children?.includes(group)));
      requireMatch(owner.isa === 'PBXGroup' && !owner.path);
      group = parent;
    }
    if (source) one(sources.files!.filter(file => objects[file]?.isa === 'PBXBuildFile' && objects[file]?.fileRef === id));
    return 'ios/' + ref.path;
  }
  const scene = path('SceneDelegate.swift', true);
  const appDelegate = path('AppDelegate.swift', true);
  const bridgingHeader = path(target + '-Bridging-Header.h', false);
  requireMatch(!/RNBoxEmbedded|RNBoxConnection/.test(files.read(bridgingHeader)));
  return { project, target, targetId, bundleId, scene, appDelegate, bridgingHeader, plist: 'ios/' + info,
    objects, root, app, phases, configsForApp, inherited };
}

type App = ReturnType<typeof targetFor>;

function swiftPM(files: Files, app: App, inputs: string[]): ExpoIOSDependencies {
  const { root, objects, app: target, phases, configsForApp } = app;
  const configPath = 'ios/' + swiftConfig;
  const sources = [
    'ios/build/generated/ios/ReactAppDependencyProvider/RCTAppDependencyProvider.mm',
    'ios/build/generated/ios/ReactCodegen/RCTModuleProviders.mm',
    'ios/build/generated/autolinking/AutolinkedAggregate/AutolinkedAggregate.swift',
    'ios/build/generated/autolinking/expo/ExpoModulesProvider.swift',
    'ios/build/xcframeworks/ReactHeadersTarget/empty.c',
  ];
  inputs.push(configPath, ...sources, ...Array.from(packages.keys(), p => 'ios/' + p + '/Package.swift'));
  requireMatch(!files.exists(lockPath) && !files.exists('ios/Pods') && !files.list('ios').some(p => p.endsWith('.xcworkspace')));
  // The finalized mod sees the stock Podfile and [CP] phases before setupSwiftPMAsync.
  if (!root.packageReferences?.length && !target.packageProductDependencies?.length) {
    requireMatch(!files.exists('ios/ReactNativeSPM') && !configsForApp.some(c => c.baseConfigurationReference) &&
      !Object.values(objects).some(o => /SwiftPackage/.test(o.isa)) &&
      !inputs.some(p => p.endsWith('/Package.swift') && files.exists(p)));
    return { manager: 'swiftpm', resolution: 'pending' };
  }
  // Local manifests can survive the deletion of their generated targets. Binary
  // headers are cache links, so check presence without loading external files.
  for (const source of sources) requireMatch(files.read(source).trim());
  for (const name of ['ReactNativeHeaders', 'ReactNativeDependenciesHeaders']) {
    requireMatch(files.exists('ios/build/xcframeworks/' + name + '.xcframework/Info.plist'));
  }
  const frameworks = one(phases.filter(p => p.isa === 'PBXFrameworksBuildPhase'));
  const products = target.packageProductDependencies!;
  requireMatch(!phases.some(p => p.name?.startsWith('[CP]')));
  requireMatch(root.packageReferences?.length === packages.size && products.length === [...packages.values()].flat().length);
  for (const [path, names] of packages) {
    const id = one(root.packageReferences.filter(id => objects[id]?.isa === 'XCLocalSwiftPackageReference' &&
      objects[id]?.relativePath === path));
    const text = files.read('ios/' + path + '/Package.swift').replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '');
    for (const name of names) {
      const product = one(products.filter(p => objects[p]?.isa === 'XCSwiftPackageProductDependency' &&
        objects[p]?.package === id && objects[p]?.productName === name));
      one(frameworks.files!.filter(file => objects[file]?.isa === 'PBXBuildFile' && objects[file]?.productRef === product));
      requireMatch(new RegExp('\\.library\\s*\\(\\s*name:\\s*"' + name + '"\\s*,').test(text));
    }
  }
  for (const c of configsForApp) {
    requireMatch(c.buildSettings?.SWIFT_ACTIVE_COMPILATION_CONDITIONS === undefined);
    const ref = objects[c.baseConfigurationReference!]!;
    requireMatch(ref.isa === 'PBXFileReference' && ref.path === swiftConfig && ref.sourceTree === 'SOURCE_ROOT');
  }
  const config = files.read(configPath).replace(/^[ \t]+/gm, '');
  requireMatch(!/^(?:#include|GCC_PREPROCESSOR_DEFINITIONS|OTHER_SWIFT_FLAGS|OTHER_CFLAGS|OTHER_CPLUSPLUSFLAGS|EXCLUDED_SOURCE_FILE_NAMES|SWIFT_OBJC_BRIDGING_HEADER)/m.test(config));
  requireMatch(/^RN_SPM_FLAVOR\[config=Debug\] = debug$/m.test(config) &&
    /^RN_SPM_FLAVOR\[config=Release\] = release$/m.test(config) &&
    one(config.match(/^SWIFT_ACTIVE_COMPILATION_CONDITIONS.*$/gm) ?? []) ===
      'SWIFT_ACTIVE_COMPILATION_CONDITIONS[config=Debug] = $(inherited) DEBUG' &&
    /^OTHER_LDFLAGS = .*RN_SPM_REACT_BINARY.*RN_SPM_HERMES_BINARY/m.test(config));
  return { manager: 'swiftpm', resolution: 'resolved' };
}

function cocoaPods(files: Files, app: App, expo: ExpoProfile, inputs: string[]): ExpoIOSDependencies {
  const workspace = 'ios/' + app.target + '.xcworkspace';
  const contents = workspace + '/contents.xcworkspacedata';
  inputs.push(contents);
  requireMatch(!files.exists('ios/ReactNativeSPM') &&
    !Object.values(app.objects).some(o => /SwiftPackage/.test(o.isa) || o.path === swiftConfig) &&
    !app.root.packageReferences?.length && !app.app.packageProductDependencies?.length);
  const podfile = files.read('ios/Podfile').replace(/^\s*#.*$/gm, '');
  requireMatch(one([...podfile.matchAll(/^\s*target\s+['"]([\w.-]+)['"]\s+do/gm)])[1] === app.target &&
    /\buse_expo_modules!/.test(podfile) && /\buse_native_modules!/.test(podfile) && /\buse_react_native!/.test(podfile) &&
    /:hermes_enabled\s*=>\s*podfile_properties\['expo.jsEngine'\] == nil \|\| podfile_properties\['expo.jsEngine'\] == 'hermes'/.test(podfile) &&
    !/:(?:fabric_enabled|new_arch_enabled)|RCT_NEW_ARCH_ENABLED/.test(podfile));
  const result = (pods: IOSInput['pods']): ExpoIOSDependencies => ({ manager: 'cocoapods', workspace, pods });
  if (files.exists(contents)) {
    const text = files.read(contents).replace(/<!--[\s\S]*?-->/g, '');
    requireMatch(text.includes('"group:' + app.project.slice(4) + '"') && text.includes('"group:Pods/Pods.xcodeproj"'));
  }
  if (!files.exists(lockPath)) {
    requireMatch(!files.exists(manifestPath));
    return result('pending');
  }
  const lock = files.read(lockPath);
  if (files.exists(manifestPath) && files.read(manifestPath) !== lock) return result('drift');
  const lines = lock.split('\n');
  for (const name of ['React-Core', 'React-Fabric']) requireMatch(lines.includes('  - ' + name + ' (' + expo.reactNative + '):'));
  requireMatch(/^  - hermes-engine \([\d.]+\):/m.test(lock) && lock.includes('\n  - Expo (' + expo.sdk + '.'));
  if (!files.exists(manifestPath) || !files.exists(contents)) return result('pending');
  requireMatch(files.exists('ios/Pods/Pods.xcodeproj/project.pbxproj'));
  const frameworks = one(app.phases.filter(p => p.isa === 'PBXFrameworksBuildPhase'));
  one(frameworks.files!.filter(file => {
    const link = app.objects[file]!;
    const ref = app.objects[link.fileRef!];
    return link.isa === 'PBXBuildFile' && ref?.isa === 'PBXFileReference' &&
      ref.sourceTree === 'BUILT_PRODUCTS_DIR' && ref.path === 'libPods-' + app.target + '.a';
  }));
  for (const c of app.configsForApp) {
    const ref = app.objects[c.baseConfigurationReference!]!;
    const prefix = 'Pods-' + app.target;
    requireMatch(ref.isa === 'PBXFileReference' && ref.sourceTree === '<group>' &&
      ref.path === 'Target Support Files/' + prefix + '/' + prefix + '.' + c.name!.toLowerCase() + '.xcconfig');
    requireMatch(files.exists('ios/Pods/' + ref.path));
    one(Object.values(app.objects).filter(o => o.isa === 'PBXGroup' && o.path === 'Pods' &&
      o.children?.includes(c.baseConfigurationReference!)));
    const parent = one(app.inherited.filter(p => p.name === c.name)).buildSettings!;
    if (c.name === 'Debug') requireMatch(/\bDEBUG\b/.test(String(c.buildSettings?.SWIFT_ACTIVE_COMPILATION_CONDITIONS ??
      parent.SWIFT_ACTIVE_COMPILATION_CONDITIONS)));
  }
  return result('installed');
}

function delegates(files: Files, app: App) {
  function swift(path: string) {
    const source = files.read(path);
    requireMatch(!/"""|RNBoxEmbedded/.test(source));
    return source.replace(/"(?:\\.|[^"\\\n])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, s =>
      s.startsWith('/') ? ' ' : /^"[\w./-]+"$/.test(s) ? s : '""').replace(/\s+/g, ' ').trim();
  }
  // Config plugins add imports, statements and handlers. Keep them, but require
  // the factory lifecycle and leave the two overridden scene methods to RNBox.
  const scene = swift(app.scene);
  one(files.read(app.scene).match(/^}[ \t]*\r?$/gm) ?? []);
  requireMatch(/^(?:(?:@\w+ |internal |public )*import \w+ )+@objc\(SceneDelegate\) class SceneDelegate: ExpoAppSceneDelegate \{.*\}$/.test(scene) &&
    /\bimport Expo\b/.test(scene) && !/\bwillConnectTo\b|\bsceneDidDisconnect\b/.test(scene));
  const delegate = swift(app.appDelegate);
  const launch = /public override func application\(\s*_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: \[UIApplication.LaunchOptionsKey: Any\]\? = nil\s*\) -> Bool \{(.*?)return super\.application\(application, didFinishLaunchingWithOptions: launchOptions\) \}/.exec(delegate)?.[1];
  requireMatch(launch);
  let at = -1;
  const steps = ['let delegate = ReactNativeDelegate()', 'let factory = ExpoReactNativeFactory(delegate: delegate)',
    'delegate.dependencyProvider = RCTAppDependencyProvider()', 'reactNativeDelegate = delegate', 'reactNativeFactory = factory'];
  for (const step of steps) {
    one(launch.split(step).slice(1));
    const next = launch.indexOf(step);
    requireMatch(next > at);
    at = next;
  }
  // The factory must be created unconditionally.
  requireMatch(!/[{}#]/.test(launch.slice(launch.indexOf(steps[0]!), at)));
  requireMatch(delegate.includes('@main class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {') &&
    delegate.includes('var reactNativeFactory: RCTReactNativeFactory?') &&
    delegate.includes('class ReactNativeDelegate: ExpoReactNativeFactoryDelegate {') &&
    delegate.includes('#if DEBUG return RCTBundleURLProvider.sharedSettings().jsBundleURL(forBundleRoot: ".expo/.virtual-metro-entry") ' +
      '#else return Bundle.main.url(forResource: "main", withExtension: "jsbundle") #endif') &&
    !/\b(?:reactNativeFactoryModuleName|startReactNative)\b/.test(delegate));
  one(delegate.match(/\breactNativeFactory\s*=/g) ?? []);
}

export function expoIOS(files: Files, checks: Check[], component: string | undefined, expo: ExpoProfile,
  parse: (source: string) => XcodeProject, checkScene: (text: string) => void,
  schemeFor: (files: Files, target: Target) => string): ExpoIOSInput | undefined {
  if (!files.exists('ios')) {
    checks.push({ name: 'prebuild', state: 'limited', reason: 'Missing Expo iOS project.',
      hint: 'Run expo prebuild --platform ios explicitly, then rerun doctor.' });
    return;
  }
  const app = checked(checks, 'target', 'Could not verify the Expo app target.',
    'Check the project, source membership, bridging header and Debug and Release configurations.', () =>
      targetFor(files, expo, parse));
  if (!app) return;
  const scheme = checked(checks, 'scheme', 'Could not verify a shared launch scheme.',
    'Check the app LaunchAction and BlueprintIdentifier.', () => schemeFor(files, app));
  if (!scheme) return;
  const { project, target, targetId, bundleId, scene, appDelegate, bridgingHeader } = app;
  const inputs = [appDelegate, app.plist, project + '/xcshareddata/xcschemes/' + scheme + '.xcscheme',
    'ios/Podfile.properties.json', 'ios/Podfile', lockPath, manifestPath];
  const manager = checked(checks, 'dependencies', 'Could not verify Expo iOS dependency linkage.',
    'Compare ios.useCocoaPods with the generated target, Hermes settings, Pods and Swift packages.', () => {
      requireMatch(expo.sdk === 58 ? expo.useCocoaPods !== false && /^0\.88\.\d+$/.test(expo.reactNative) :
        expo.sdk === 59 && /^0\.89\.\d+$/.test(expo.reactNative));
      const properties = JSON.parse(files.read('ios/Podfile.properties.json'));
      requireMatch(properties['expo.jsEngine'] === 'hermes' && ![false, 'false'].includes(properties.newArchEnabled));
      return expo.useCocoaPods === false ? swiftPM(files, app, inputs) : cocoaPods(files, app, expo, inputs);
    });
  if (!component || !manager) return;
  const startup = checked(checks, 'scene', 'Could not verify single-scene Expo startup.',
    'Check Info.plist, ExpoAppSceneDelegate and the app delegate factory.', () => {
      requireMatch(component === 'main');
      checkScene(files.read(app.plist));
      delegates(files, app);
      return true;
    });
  if (startup) return { platform: 'ios', entry: 'ExpoAppSceneDelegate', project, target, targetId, bundleId, scheme,
    plist: app.plist, scene, appDelegate, bridgingHeader, expo, inputs: inputs.sort(), ...manager };
}
