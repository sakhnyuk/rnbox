import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import { z } from 'zod';
import { checkEntry, checkScene } from '../build/ios/scene.js';
import { expoIOS } from './expo-ios.js';
import type { Check, ExpoIOSInput, ExpoProfile, IOSInput } from './contracts.js';
import { checked, Files, one, requireMatch } from './project.js';

function plist(input: string) {
  try { return JSON.parse(input); } catch {
    // Read data only. Never load the workspace, build phases or Podfile.
    return JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], {
      input, encoding: 'utf8', stdio: 'pipe', timeout: 3000, maxBuffer: 4 * 1024 * 1024,
    }));
  }
}

const projectSchema = z.object({
  rootObject: z.string().optional(),
  objects: z.record(z.string(), z.object({
    isa: z.string(), name: z.string().optional(), productType: z.string().optional(),
    buildPhases: z.array(z.string()).optional(), buildConfigurationList: z.string().optional(),
    buildConfigurations: z.array(z.string()).optional(), buildSettings: z.record(z.string(), z.unknown()).optional(),
    mainGroup: z.string().optional(), targets: z.array(z.string()).optional(), baseConfigurationReference: z.string().optional(),
    packageReferences: z.array(z.string()).optional(), packageProductDependencies: z.array(z.string()).optional(),
    productRef: z.string().optional(), package: z.string().optional(), productName: z.string().optional(), relativePath: z.string().optional(),
    files: z.array(z.string()).optional(), fileRef: z.string().optional(), sourceTree: z.string().optional(),
    path: z.string().optional(), children: z.array(z.string()).optional(),
  })),
});

export type XcodeProject = z.infer<typeof projectSchema>;

function xcode(files: Files) {
  const root = one(files.list('ios').filter(name => name.endsWith('.xcodeproj')));
  const project = 'ios/' + root;
  const workspace = 'ios/' + one(files.list('ios').filter(name => name.endsWith('.xcworkspace')));
  requireMatch(files.read(workspace + '/contents.xcworkspacedata').includes('"group:' + root + '"'));
  const { objects } = projectSchema.parse(plist(files.read(project + '/project.pbxproj')));
  const [targetId, target] = one(Object.entries(objects).filter(([, o]) =>
    o.isa === 'PBXNativeTarget' && o.productType === 'com.apple.product-type.application'));
  requireMatch(target.name && /^[A-Za-z_]\w*$/.test(target.name) && /^[\w-]+$/.test(targetId));
  const configs = objects[target.buildConfigurationList!]?.buildConfigurations?.map(id => objects[id]!);
  requireMatch(configs && configs.map(c => c.name).sort().join(',') === 'Debug,Release');
  const projectConfig = one(Object.values(objects).filter(o => o.isa === 'PBXProject'));
  const inherited = objects[projectConfig.buildConfigurationList!]?.buildConfigurations?.map(id => objects[id]!);
  requireMatch(inherited && inherited.map(c => c.name).sort().join(',') === 'Debug,Release');
  for (const c of configs) {
    const parent = one(inherited.filter(item => item.name === c.name)).buildSettings;
    const settings = { ...parent, ...c.buildSettings };
    requireMatch(['true', 'YES', '1'].includes(String(settings.USE_HERMES)));
    const conditions = String(settings.SWIFT_ACTIVE_COMPILATION_CONDITIONS ?? '')
      .replace('$(inherited)', String(parent?.SWIFT_ACTIVE_COMPILATION_CONDITIONS ?? ''));
    requireMatch(/\bDEBUG\b/.test(conditions) === (c.name === 'Debug'));
    requireMatch(!/\bDEBUG\b/.test(String(settings.OTHER_SWIFT_FLAGS ?? '')));
  }
  const { INFOPLIST_FILE, PRODUCT_BUNDLE_IDENTIFIER } = configs[0]!.buildSettings!;
  requireMatch(typeof INFOPLIST_FILE === 'string' && typeof PRODUCT_BUNDLE_IDENTIFIER === 'string' &&
    // The React Native template derives the last segment from the product name.
    /^[\w.-]+(?:\$\(PRODUCT_NAME(?::rfc1034identifier)?\))?$/.test(PRODUCT_BUNDLE_IDENTIFIER));
  for (const c of configs) {
    requireMatch(c.buildSettings?.INFOPLIST_FILE === INFOPLIST_FILE &&
      c.buildSettings.PRODUCT_BUNDLE_IDENTIFIER === PRODUCT_BUNDLE_IDENTIFIER);
  }
  const sources = one(target.buildPhases!.map(id => objects[id]!).filter(o => o.isa === 'PBXSourcesBuildPhase'));
  const paths = sources.files!.map(id => {
    const ref = objects[id]!.fileRef!;
    const file = objects[ref]!;
    requireMatch(file.sourceTree === '<group>' && file.path &&
      !Object.values(objects).some(o => o.path && o.children?.includes(ref)));
    return 'ios/' + file.path;
  });
  const scene = one(paths.filter(p => basename(p) === 'SceneDelegate.swift'));
  checkEntry(files.read(one(paths.filter(p => basename(p) === 'AppDelegate.swift'))));
  return { project, workspace, targetId, target: target.name, scene,
    bundleId: PRODUCT_BUNDLE_IDENTIFIER, plist: 'ios/' + INFOPLIST_FILE };
}

function schemeFor(files: Files, app: Pick<IOSInput, 'project' | 'targetId' | 'target'>) {
  const dir = app.project + '/xcshareddata/xcschemes';
  const file = one(files.list(dir).filter(name => name.endsWith('.xcscheme')));
  const source = files.read(dir + '/' + file).replace(/<!--[\s\S]*?-->/g, '');
  const launch = one(source.match(/<LaunchAction\b[^>]*>[\s\S]*?<\/LaunchAction>/g) ?? []);
  requireMatch(/<LaunchAction\b[^>]*\bbuildConfiguration\s*=\s*"Debug"/.test(launch));
  const ref = one(launch.match(/<BuildableReference\b[^>]*>/g) ?? []);
  requireMatch(/\bBlueprintIdentifier\s*=\s*"([^"]+)"/.exec(ref)?.[1] === app.targetId &&
    /\bBlueprintName\s*=\s*"([^"]+)"/.exec(ref)?.[1] === app.target &&
    /\bReferencedContainer\s*=\s*"container:([^"]+)"/.exec(ref)?.[1] === basename(app.project));
  return basename(file, '.xcscheme');
}

function podsFor(files: Files, target: string): IOSInput['pods'] {
  const podfile = files.read('ios/Podfile').replace(/^\s*#.*$/gm, '');
  requireMatch(one([...podfile.matchAll(/^\s*target\s+['"]([\w.-]+)['"]\s+do/gm)])[1] === target &&
    /\buse_react_native!/.test(podfile) && /\buse_native_modules!/.test(podfile) &&
    !/:(?:hermes_enabled|fabric_enabled|new_arch_enabled)|USE_HERMES|RCT_NEW_ARCH_ENABLED/.test(podfile));
  const lock = files.read('ios/Podfile.lock');
  const names = lock.split('\n').map(line => line.trim());
  const { version } = JSON.parse(files.read('node_modules/react-native/package.json'));
  for (const name of ['React-Core', 'React-Fabric']) requireMatch(names.includes('- ' + name + ' (' + version + '):'));
  requireMatch(/^  - hermes-engine \([\d.]+\):/m.test(lock));
  if (!files.exists('ios/Pods/Manifest.lock')) return 'pending';
  return files.read('ios/Pods/Manifest.lock') === lock ? 'installed' : 'drift';
}

function sceneInfo(text: string, expo: boolean) {
  const info = plist(text);
  const manifest = info.UIApplicationSceneManifest;
  const roles = manifest.UISceneConfigurations;
  const scenes = roles.UIWindowSceneSessionRoleApplication;
  if (expo) requireMatch(info.CFBundleIdentifier === '$(PRODUCT_BUNDLE_IDENTIFIER)');
  requireMatch((info.RCTNewArchEnabled === true || (expo && info.RCTNewArchEnabled === undefined)) &&
    manifest.UIApplicationSupportsMultipleScenes === false &&
    Object.keys(roles).length === 1 && Array.isArray(scenes) && scenes.length === 1 &&
    scenes[0].UISceneDelegateClassName === '$(PRODUCT_MODULE_NAME).SceneDelegate' && !scenes[0].UISceneStoryboardFile);
}

export function ios(files: Files, checks: Check[], component?: string, expo?: ExpoProfile): IOSInput | ExpoIOSInput | undefined {
  if (expo) return expoIOS(files, checks, component, expo, text => projectSchema.parse(plist(text)),
    text => sceneInfo(text, true), schemeFor);
  const app = checked(checks, 'target', 'Could not verify a single app target with Debug and Release.',
    'Check the workspace, project.pbxproj, Sources, configurations and AppDelegate.', () => xcode(files));
  if (!app) return;
  const scheme = checked(checks, 'scheme', 'Could not verify a shared launch scheme.',
    'Check the app LaunchAction and BlueprintIdentifier.', () => schemeFor(files, app));
  const pods = checked(checks, 'pods', 'Could not verify React, Hermes and Fabric in Pods.',
    'Check the Podfile target and Podfile.lock versions.', () => podsFor(files, app.target));
  if (!component) return;
  const scene = checked(checks, 'scene', 'Could not verify React Native startup in a single scene.',
    'Check Info.plist, the window and the SceneDelegate factory.', () => {
      sceneInfo(files.read(app.plist), false);
      checkScene(files.read(app.scene), component);
      return true;
    });
  if (scheme && scene && pods) return { platform: 'ios', ...app, scheme, pods, entry: 'SceneDelegate.startReactNative' };
}

// Only the trace factory relies on the prebuilt module provider and delegate order.
// Keep this check scoped to tracing and never evaluate a Podfile.
export function checkTraceInputs(project: string, transport: boolean) {
  const files = new Files(project);
  const lock = files.read('ios/Podfile.lock');
  requireMatch(/^  - React-Core-prebuilt \(0\.88\.2\):$/m.test(lock) && files.read('ios/Pods/Manifest.lock') === lock);
  function pin(path: string, expected: string) {
    const file = files.path(path);
    requireMatch(lstatSync(file).nlink === 1 && createHash('sha256').update(files.read(path)).digest('hex') === expected);
  }
  const rn = 'node_modules/react-native/Libraries/';
  pin(rn + 'AppDelegate/RCTReactNativeFactory.mm', 'bcc4987e316b4b343d56527c813caaf53b947905057e441de33e04c07f9a99e3');
  if (!transport) return;
  pin(rn + 'AppDelegate/RCTAppSetupUtils.mm', '303bec79f385d1f1f09967a9057e752a5b1444eaaecb2011d7b1418ae4547dee');
  pin(rn + 'Network/RCTNetworking.mm', 'a3f94df396bde10d3661b47b4bf4514c3fbaf942445bd50a03d9d1c304355006');
  pin(rn + 'Network/RCTNetworkTask.mm', 'd3f751a626f63f01894cd93b6c11ecad27fcce7c61cf3b9a27b47047b90e4eff');
  pin(rn + 'Network/RCTHTTPRequestHandler.mm', '41fa3b2bb2c67686572882ddb58cb633ad8976efc902469d76fe33b7e73dbdb5');
  // The supported codegen provider contributes no extra request handlers.
  pin('ios/build/generated/ios/ReactCodegen/RCTModulesConformingToProtocolsProvider.mm',
    'f6cbca7d9e24ac11045fabdabfff5ce7f83d18ee4b777c8b21be499e471de0fa');
}
