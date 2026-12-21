import { realpathSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { readManifest } from '../../project.js';
import type { Platform } from '../../protocol.js';
import { versionMismatch } from '../catalog.js';
import { nativeProblem } from '../diagnostics.js';
import { canonical, digest, inside } from '../files.js';
import { nativeModule } from '../native.js';
import type { ExpoProfile, Inputs, NativeModules, Project, Run } from '../types.js';
import { checkExpo, cryptoVersion, expoPins, unsupported } from './profile.js';

export const launcher: Inputs = {
  'expo-dev-client': expoPins['expo-dev-client'], 'expo-dev-launcher': '58.1.1',
  'expo-dev-menu': '58.0.13', 'expo-dev-menu-interface': '58.0.2',
  'expo-manifests': '58.0.1', 'expo-json-utils': '58.0.1', 'expo-updates-interface': '58.0.1',
};

const reactPackages: Inputs = Object.fromEntries(Object.entries(expoPins)
  .filter(([name]) => name === 'expo' || name.startsWith('react-native-')));

function expected(platform: Platform, crypto: boolean): Inputs {
  return {
    expo: expoPins.expo, '@expo/dom-webview': '58.0.2', '@expo/log-box': '58.0.16',
    'expo-asset': '58.0.21', 'expo-constants': expoPins['expo-constants'], 'expo-file-system': '58.0.18',
    'expo-font': '58.0.12', 'expo-keep-awake': '58.0.4', 'expo-linking': expoPins['expo-linking'],
    'expo-localization': expoPins['expo-localization'], 'expo-modules-core': '58.2.3',
    'expo-router': expoPins['expo-router'], 'expo-status-bar': expoPins['expo-status-bar'],
    ...(platform === 'ios' && { 'expo-modules-jsi': '58.0.24', 'expo-glass-effect': '58.0.6' }),
    ...(crypto && { 'expo-crypto': cryptoVersion }),
  };
}

export async function expoLinks(root: string, platform: Platform, run: Run, staged: boolean) {
  const pkg = readManifest(join(root, 'package.json'));
  const packages = expected(platform, !!pkg.dependencies['expo-crypto']);
  const pins = staged ? packages : { ...packages, ...launcher };
  const cli = join(root, 'node_modules/expo-modules-autolinking/bin/expo-modules-autolinking.js');
  async function query(command: string, target: string) {
    try {
      const result = await run(process.execPath, [cli, command, '--platform', target, '--json'],
        { cwd: root, sensitive: true });
      return JSON.parse(result.stdout);
    } catch {
      throw nativeProblem(platform, 'PROJECT_INVALID', 'Could not verify expo-modules-autolinking ' + command,
        'Check the Expo installation and local autolinking CLI output.');
    }
  }
  const [expo, rn, graph] = await Promise.all([
    query('resolve', platform === 'ios' ? 'apple' : platform),
    query('react-native-config', platform), query('verify', platform),
  ]);
  if (graph.duplicates?.length !== 0) throw unsupported(platform, 'Found duplicate native Expo dependencies');
  if (rn.root !== root || rn.reactNativePath !== join(root, 'node_modules/react-native') ||
      canonical(Object.keys(rn.dependencies).sort()) !== canonical(Object.keys(reactPackages).sort()) ||
      expo.extraDependencies?.length || expo.coreFeatures?.length ||
      canonical(expo.modules.map((m: {packageName: string}) => m.packageName).sort()) !== canonical(Object.keys(pins).sort())) {
    throw unsupported(platform, 'Expo Modules or React Native autolinking falls outside the SDK 58 profile');
  }
  const native: NativeModules = {};
  for (const [name, version] of Object.entries(reactPackages)) {
    const dep = rn.dependencies[name];
    const dir = join(root, 'node_modules', name);
    const manifest = readManifest(join(dir, 'package.json'));
    const target = dep.platforms[platform];
    if (dep.name !== name || dep.root !== dir || manifest.version !== version || (target.version && target.version !== version)) {
      throw versionMismatch(platform, name, version);
    }
    native[name] = nativeModule(root, dir, platform, target, version, manifest.codegenConfig,
      name === 'react-native-reanimated' ? ['react-native-worklets'] : []);
  }
  const roots: Inputs = {}, pods: ExpoProfile['pods'] = {}, selected: Record<string, unknown> = {};
  for (const mod of expo.modules) {
    const name: string = mod.packageName;
    const dirs: string[] = platform === 'ios' ? mod.pods.map((pod: any) => pod.podspecDir)
      : mod.projects.map((project: any) => project.sourceDir);
    if (!dirs.length) throw unsupported(platform, 'Missing native Expo Modules directory for ' + name);
    const dir = dirs.find(path => path.endsWith('/node_modules/' + name)) ?? dirname(dirs[0]!);
    if (!inside(root, dir) || !dir.endsWith('/node_modules/' + name) || realpathSync.native(dir) !== dir ||
        dirs.some(path => !inside(dir, realpathSync.native(path)))) {
      throw unsupported(platform, 'Expo Modules path is outside the local installation');
    }
    const manifest = readManifest(join(dir, 'package.json'));
    if (manifest.name !== name || manifest.version !== pins[name] || mod.packageVersion !== pins[name]) {
      throw versionMismatch(platform, name, pins[name]!);
    }
    roots[name] = relative(root, dir);
    if (!Object.hasOwn(packages, name)) continue;
    selected[name] = mod;
    for (const pod of mod.pods ?? []) {
      if (!/^[A-Za-z][A-Za-z0-9_-]+$/.test(pod.podName) || Object.hasOwn(pods, pod.podName)) {
        throw unsupported(platform, 'Duplicate or invalid pod name in Expo autolinking');
      }
      pods[pod.podName] = { npm: name, dir: relative(root, pod.podspecDir) };
    }
  }
  const autolinking = digest(canonical({ selected, dependencies: rn.dependencies }).replaceAll(root + '/', '<root>/'));
  return { modules: reactPackages, native, autolinking, packages, roots, pods };
}

export async function inspectExpo(root: string, platform: Platform, run: Run) {
  const config = checkExpo(root, platform);
  const { modules, native, autolinking, packages, roots, pods } = await expoLinks(root, platform, run, false);
  const project: Project = {
    root, platform, modules, native, componentName: 'main',
    features: { screens: true, safeArea: true, asyncStorage: false },
    expo: { config, packages, roots, pods, excluded: launcher },
  };
  return { project, autolinking };
}
