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
    throw unsupported('Поддерживается стандартный Podfile React Native с одним target без ручных подключений');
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
        throw unsupported('Переопределены параметры сборки ' + pod.name + '.', 'Уберите ' + flag + ' из окружения RNBox.');
      }
    }
  }
  for (const name of Object.keys(env)) {
    if (env[name] !== undefined &&
      /^(RCT_|HERMES_|REACT_NATIVE_|USE_FRAMEWORKS$|USE_HERMES$|USE_THIRD_PARTY_JSC$|DISABLE_CODEGEN$|ENTERPRISE_REPOSITORY$|XCODE_XCCONFIG_FILE$|TOOLCHAINS$|SDKROOT$|OTHER_(C|CPLUSPLUS|LD|SWIFT)FLAGS$)/.test(name)) {
      throw unsupported('Переопределены параметры сборки iOS.',
        'Уберите переопределения RCT_*, HERMES_*, USE_FRAMEWORKS, SDKROOT и флагов Xcode из окружения RNBox.');
    }
  }
  if (project.expo && Object.keys(env).some(name =>
    /^(RNS_|EX_DEV_CLIENT_|EXPO_USE_|EXPO_PRECOMPILED_|EXPO_MODULES_|EXPO_AUTOLINKING_|EXPO_CUSTOM_BUILD_ROOT$|PROJECT_ROOT$)/.test(name))) {
    throw unsupported('Переопределены параметры сборки Expo или Screens.',
      'Уберите настройки Expo autolinking, precompiled modules, EX_DEV_CLIENT_*, EXPO_CUSTOM_BUILD_ROOT, PROJECT_ROOT и RNS_* из окружения RNBox.');
  }
}

function failure(ctx: Context, error: unknown): HostSupport {
  ctx.signal?.throwIfAborted();
  return { ok: false, issue: error instanceof DiagnosticError ? error.issue : issueFor('ios', 'project', 'PROJECT_INVALID',
    'Не удалось прочитать проект iOS.', 'Проверьте ios/Podfile, project.pbxproj, исходники делегатов и Info.plist.') };
}

async function injected(ctx: Context, name: string): Promise<HostSupport> {
  const dir = join(ctx.project.root, 'ios');
  if (existsSync(join(dir, 'RNBoxInjected'))) {
    return failure(ctx, unsupported('Каталог ios/RNBoxInjected уже занят.', 'Перенесите существующий каталог перед сборкой.'));
  }
  try {
    const lock = await readFile(join(dir, 'Podfile.lock'), 'utf8');
    const template = await readFile(join(ctx.templateDir, 'ios/Podfile.lock'), 'utf8');
    verifyPods(template, lock, ctx.project);
    const scheme = await readFile(join(dir, name + '.xcodeproj/xcshareddata/xcschemes', name + '.xcscheme'), 'utf8');
    if (!scheme.includes('"' + name + '.app"') || /<(PreActions|PostActions)\b/.test(scheme)) throw new Error();
    return { ok: true };
  } catch {
    return failure(ctx, unsupported('Injected требует совместимый Podfile.lock и общую схему приложения.',
      'Сверьте pod install с версиями проекта и включите Shared для схемы app target без дополнительных действий.'));
  }
}

export async function analyze(ctx: Context): Promise<HostAnalysis> {
  try {
    environment(ctx);
    if (ctx.project.expo) {
      return { managed: { ok: true }, injected: failure(ctx, unsupported('Expo Injected на iOS пока не поддерживается.',
        'Используйте --host managed с поддерживаемым профилем Expo Router.')) };
    }
    const dir = join(ctx.project.root, 'ios');
    const projects = (await readdir(dir)).filter(name => name.endsWith('.xcodeproj'));
    if (projects.length !== 1) throw unsupported('В ios/ требуется один проект Xcode');
    const podfile = await readFile(join(dir, 'Podfile'), 'utf8');
    checkPodfile(podfile);
    const { name, manual } = await checkXcode(ctx, projects[0]!);
    if (/^\s*target\s+['"]([^'"]+)['"]/m.exec(podfile)?.[1] !== name) {
      throw unsupported('Target Podfile не совпадает с приложением Xcode.');
    }
    return {
      managed: manual ? failure(ctx, unsupported('Managed не переносит ручное подключение исходников, ресурсов или инициализацию приложения.',
        'Проверьте поддержку --host injected для исходного приложения.')) : { ok: true },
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
