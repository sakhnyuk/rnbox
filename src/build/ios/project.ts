import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkXcode } from './xcode.js';
import { unsupported } from './scene.js';
import { DiagnosticError, issueFor } from '../diagnostics.js';
import type { Context, HostAnalysis, HostSupport } from '../types.js';
import { podProfile, verifyPods } from './pods.js';

// Keep Expo pods tied to the staged sources. The SDK's precompiled mode can
// fall back to source per pod depending on the availability of remote archives.
export const expoIOS = {
  deploymentTarget: '16.4',
  // This is a required result of the Router mod, never injected by the runner.
  RNS_GAMMA_ENABLED: '1',
  env: {
    EXPO_USE_PRECOMPILED_MODULES: '0',
    EX_DEV_CLIENT_NETWORK_INSPECTOR: 'false',
    RCT_USE_PREBUILT_RNCORE: '1',
    RCT_USE_RN_DEP: '1',
  },
} as const;

// The staged host uses its own Podfile, delegates and resources. Never execute
// the app's Podfile or silently accept manual native integration.
function checkPodfile(text: string) {
  const code = text.replace(/^\s*#.*$/gm, '');
  const framework = code.match(/use_frameworks!.*/g) ?? [];
  const imports = code.match(/^\s*require_relative.*$/gm) ?? [];
  if (!/\buse_native_modules!/.test(code) || !/\buse_react_native!/.test(code) ||
      code.match(/^\s*target\s+/gm)?.length !== 1 ||
      /\b(?:pod|plugin|source|pre_install|post_integrate|abstract_target|install!|script_phase)[(\s]/.test(code) ||
      /:hermes_enabled|:fabric_enabled|:new_arch_enabled|:production|\$MMKVLogLevel\s*=|\bENV\[[^\]]+\]\s*=/.test(code) ||
      imports.some(line => !/react-native\/scripts\/react_native_pods(?:\.rb)?['"]\s*$/.test(line)) ||
      framework.some(line => !/^use_frameworks!\s+:linkage\s*=>\s*linkage\.to_sym\s*$/.test(line))) {
    throw unsupported('Expected a standard React Native Podfile with a single target and no manual dependencies');
  }
}

function environment({ project, env }: Context) {
  const overrides: Record<string, string[]> = {
    'react-native-mmkv': ['MMKV_LOG_LEVEL'],
    'react-native-gesture-handler': ['GH_EXAMPLE_APP_NAME'],
    'react-native-reanimated': ['IS_REANIMATED_PROFILING', 'IS_REANIMATED_EXAMPLE_APP'],
    'react-native-worklets': ['IS_WORKLETS_PROFILING', 'IS_REANIMATED_EXAMPLE_APP'],
  };
  for (const { npm, pod } of podProfile(project)) {
    for (const flag of overrides[npm] ?? []) {
      if (env[flag] !== undefined) {
        throw unsupported('Detected build settings overrides for ' + pod.name + '.', 'Remove ' + flag + ' from the RNBox environment.');
      }
    }
  }
  for (const name of Object.keys(env)) {
    if (env[name] !== undefined &&
      /^(RCT_|HERMES_|REACT_NATIVE_|USE_FRAMEWORKS$|USE_HERMES$|USE_THIRD_PARTY_JSC$|DISABLE_CODEGEN$|ENTERPRISE_REPOSITORY$|XCODE_XCCONFIG_FILE$|TOOLCHAINS$|SDKROOT$|OTHER_(C|CPLUSPLUS|LD|SWIFT)FLAGS$)/.test(name)) {
      throw unsupported('Detected iOS build settings overrides.',
        'Remove RCT_*, HERMES_*, USE_FRAMEWORKS, SDKROOT and Xcode flag overrides from the RNBox environment.');
    }
  }
  if (project.expo && Object.keys(env).some(name =>
    /^(RNS_|EX_DEV_CLIENT_|EXPO_USE_|EXPO_PRECOMPILED_|EXPO_MODULES_|EXPO_AUTOLINKING_|EXPO_CUSTOM_BUILD_ROOT$|PROJECT_ROOT$)/.test(name))) {
    throw unsupported('Detected overrides for Expo or Screens build settings.',
      'Remove Expo autolinking, precompiled modules, EX_DEV_CLIENT_*, EXPO_CUSTOM_BUILD_ROOT, PROJECT_ROOT and RNS_* settings from the RNBox environment.');
  }
}

function failure(ctx: Context, error: unknown): HostSupport {
  ctx.signal?.throwIfAborted();
  return { ok: false, issue: error instanceof DiagnosticError ? error.issue : issueFor('ios', 'project', 'PROJECT_INVALID',
    'Could not read the iOS project.', 'Check ios/Podfile, project.pbxproj, delegate sources and Info.plist.') };
}

async function injected(ctx: Context, name: string): Promise<HostSupport> {
  const dir = join(ctx.project.root, 'ios');
  if (existsSync(join(dir, 'RNBoxInjected'))) {
    return failure(ctx, unsupported('The ios/RNBoxInjected directory is already in use.', 'Move the existing directory before building.'));
  }
  try {
    const lock = await readFile(join(dir, 'Podfile.lock'), 'utf8');
    const template = await readFile(join(ctx.templateDir, 'ios/Podfile.lock'), 'utf8');
    verifyPods(template, lock, ctx.project);
    const scheme = await readFile(join(dir, name + '.xcodeproj/xcshareddata/xcschemes', name + '.xcscheme'), 'utf8');
    if (!scheme.includes('"' + name + '.app"') || /<(PreActions|PostActions)\b/.test(scheme)) throw new Error();
    return { ok: true };
  } catch {
    return failure(ctx, unsupported('Injected requires a compatible Podfile.lock and a shared app scheme.',
      'Check pod install against the project versions and enable Shared for the app target scheme without extra actions.'));
  }
}

export async function analyze(ctx: Context): Promise<HostAnalysis> {
  try {
    environment(ctx);
    if (ctx.project.expo) {
      return { managed: { ok: true }, injected: failure(ctx, unsupported('Expo Injected on iOS is currently unsupported.',
        'Use --host managed with a supported Expo Router profile.')) };
    }
    const dir = join(ctx.project.root, 'ios');
    const projects = (await readdir(dir)).filter(name => name.endsWith('.xcodeproj'));
    if (projects.length !== 1) throw unsupported('Expected one Xcode project in ios/');
    const podfile = await readFile(join(dir, 'Podfile'), 'utf8');
    checkPodfile(podfile);
    const { name, manual } = await checkXcode(ctx, projects[0]!);
    if (/^\s*target\s+['"]([^'"]+)['"]/m.exec(podfile)?.[1] !== name) {
      throw unsupported('The Podfile target does not match the Xcode app.');
    }
    return {
      managed: manual ? failure(ctx, unsupported('Managed cannot preserve manual source or resource integration or custom app initialization.',
        'Check whether --host injected supports the original app.')) : { ok: true },
      injected: await injected(ctx, name),
    };
  } catch (error) {
    const failed = failure(ctx, error);
    return { managed: failed, injected: failed };
  }
}

export async function checkProject(ctx: Context) {
  const support = (await analyze(ctx))[ctx.host ?? 'managed'];
  if (!support.ok) throw new DiagnosticError(support.issue);
  if (ctx.project.expo) return 'Expo SDK 58, Debug iphonesimulator arm64, iOS 16.4+, Hermes, Fabric';
  return 'Debug iphonesimulator arm64, iOS 16+, Hermes, Fabric, prebuilt RN';
}
