import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DiagnosticError, issueFor } from '../diagnostics.js';
import { canonical, digest } from '../files.js';
import type { Project } from '../types.js';

// Core validates npm pins and resolves native peers. These are the additional
// identities CocoaPods and RN Codegen must actually produce for this target.
interface Pod {
  name: string;
  subspecs?: string[];
  dependencies?: Record<string, string>;
  codegen: string | null;
  component?: string;
}

const pods: Record<string, Pod> = {
  'react-native-screens': { name: 'RNScreens', codegen: 'rnscreens', subspecs: ['common'], component: 'RNSScreen' },
  'react-native-safe-area-context': { name: 'react-native-safe-area-context', codegen: 'safeareacontext', subspecs: ['common', 'fabric'], component: 'RNCSafeAreaProvider' },
  '@react-native-async-storage/async-storage': { name: 'RNCAsyncStorage', codegen: 'rnasyncstorage' },
  'react-native-nitro-modules': { name: 'NitroModules', codegen: 'NitroModulesSpec' },
  'react-native-mmkv': { name: 'NitroMmkv', codegen: null, dependencies: { MMKVCore: '2.4.0' } },
  'react-native-worklets': { name: 'RNWorklets', codegen: 'rnworklets', subspecs: ['apple', 'common'] },
  'react-native-reanimated': { name: 'RNReanimated', codegen: 'rnreanimated', subspecs: ['apple', 'common', 'view'], component: 'REASharedTransitionBoundary' },
  'react-native-gesture-handler': { name: 'RNGestureHandler', codegen: 'rngesturehandler_codegen', component: 'RNGestureHandlerButton' },
  'react-native-svg': { name: 'RNSVG', codegen: 'rnsvg', subspecs: ['common'], component: 'RNSVGCircle' },
  '@shopify/react-native-skia': { name: 'react-native-skia', codegen: 'rnskia', component: 'SkiaPictureView' },
};

export function podProfile(project: Project) {
  // Expo is in both RN and Expo discovery. use_expo_modules! registers it first.
  return Object.keys(project.modules).filter(name => !(project.expo && name === 'expo')).sort().map(npm => {
    const pod = Object.hasOwn(pods, npm) && pods[npm];
    const native = project.native[npm];
    if (!pod || !native || native.codegen !== pod.codegen || native.version !== project.modules[npm] ||
        native.root !== 'node_modules/' + npm || native.ios?.podspecPath !== native.root + '/' + pod.name + '.podspec' ||
        native.requires.some(peer => !Object.hasOwn(project.modules, peer))) {
      throw new DiagnosticError(issueFor('ios', 'project', 'PROJECT_INCOMPATIBLE',
        pod ? 'Incompatible autolinking configuration for ' + pod.name : 'Unknown iOS module.',
        'Check the podspec, package version and native dependencies in react-native config.'));
    }
    return { npm, pod, native };
  });
}

export function podFingerprint(project: Project) {
  return digest(canonical(podProfile(project)));
}

function failed(detail: string) {
  return new DiagnosticError(issueFor('ios', 'build', 'BUILD_FAILED', 'Podfile.lock — ' + detail,
    'Compare the podspec and installed pods with the versions of React Native, Hermes and the selected modules.'));
}

// Read only top-level entries in CocoaPods' PODS section, including subspecs.
// Never put an untrusted line from the resolved lock into a diagnostic.
function podVersions(lock: string) {
  const section = /^PODS:\n([\s\S]*?)\nDEPENDENCIES:/m.exec(lock)?.[1];
  if (!section) throw failed('missing PODS section.');
  const versions = new Map<string, string>();
  for (const line of section.split('\n')) {
    if (!line || line.startsWith('    ')) continue;
    const match = /^  - (\S+) \(([^)]+)\):?$/.exec(line);
    if (!match || versions.has(match[1]!)) throw failed('duplicate or unknown PODS entry.');
    versions.set(match[1]!, match[2]!);
  }
  return versions;
}

export function verifyPods(template: string, resolved: string, project: Project) {
  const expected = podVersions(template);
  const actual = podVersions(resolved);
  const selected = podProfile(project);
  const sources = /^EXTERNAL SOURCES:\n([\s\S]*?)\n\S/m.exec(resolved)?.[1]?.split('\n') ?? [];
  // Keep the manual Relay lock pinned. Remove optional groups from the base
  // graph, then reconstruct the exact selection including all subspecs.
  for (const { name } of Object.values(pods)) {
    for (const key of expected.keys()) {
      if (key === name || key.startsWith(name + '/')) expected.delete(key);
    }
  }
  for (const { pod, native } of selected) {
    const index = sources.indexOf('  ' + pod.name + ':');
    if (index < 0 || sources[index + 1] !== '    :path: "../' + native.root + '"' ||
        sources.lastIndexOf('  ' + pod.name + ':') !== index) {
      throw failed('invalid source for ' + pod.name);
    }
    expected.set(pod.name, native.version);
    for (const sub of pod.subspecs ?? []) expected.set(pod.name + '/' + sub, native.version);
    for (const [name, version] of Object.entries(pod.dependencies ?? {})) expected.set(name, version);
  }
  if (project.expo) {
    const expoPods = { ...project.expo.pods };
    // SDK 58 registers this companion via spm.config.json when RNWorklets
    // is installed. It isn't listed in the regular Expo CLI resolve output.
    if (expoPods.ExpoModulesWorklets && project.modules['react-native-worklets']) {
      expoPods.ExpoModulesWorkletsAdapter = expoPods.ExpoModulesWorklets;
    }
    for (const [pod, { npm, dir }] of Object.entries(expoPods)) {
      const index = sources.indexOf('  ' + pod + ':');
      const path = sources[index + 1]?.trim();
      if (index < 0 || sources.lastIndexOf('  ' + pod + ':') !== index || path !== ':path: "../' + dir + '"') {
        throw failed('invalid Expo Modules source.');
      }
      expected.set(pod, project.expo.packages[npm]!);
    }
  }
  for (const [name, version] of expected) {
    if (actual.get(name) !== version) throw failed('missing or mismatched version for ' + name);
  }
  if (actual.size !== expected.size) {
    const extra = Object.values(pods).find(({ name }) => actual.has(name) && !expected.has(name));
    throw failed(extra ? 'unexpected module ' + extra.name : 'found an unexpected dependency.');
  }
}

export async function verifyCodegen(cwd: string, project: Project) {
  const dir = join(cwd, 'build/generated/ios/ReactCodegen');
  let provider: string | undefined;
  for (const { pod } of podProfile(project)) {
    if (!pod.codegen) continue;
    try {
      await access(join(dir, pod.codegen + 'JSI.h'));
      if (pod.component) {
        provider ??= await readFile(join(dir, 'RCTThirdPartyComponentsProvider.mm'), 'utf8');
        if (!provider.includes(`@"${pod.component}": NSClassFromString(`)) {
          throw new Error();
        }
      }
    } catch {
      throw new DiagnosticError(issueFor('ios', 'build', 'BUILD_FAILED',
        'Codegen did not confirm registration of ' + pod.name,
        'Check the package codegenConfig and generated ReactCodegen output for iOS.'));
    }
  }
}
