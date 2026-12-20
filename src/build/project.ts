import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { expoMetroOwner, installedVersion, metroOwner, profile, readManifest } from '../project.js';
import type { Platform } from '../protocol.js';
import { catalog, checkGraph, incompatible, nativeInputs, versionMismatch } from './catalog.js';
import { expoPins, expoProject, expoTools } from './expo/profile.js';
import { inspectExpo, launcher } from './expo/link.js';
import { nativeProblem } from './diagnostics.js';
import { canonical, digest, inside } from './files.js';
import { nativeModule } from './native.js';
import type { Inputs, NativeModules, Project, Run } from './types.js';

const tools = {
  '@react-native-community/cli': '20.2.0',
  '@react-native-community/cli-platform-android': '20.2.0',
  '@react-native-community/cli-platform-ios': '20.2.0',
};

export function hostManifest(project: Project) {
  if (project.expo) return {
    name: 'rnbox-host', private: true, version: '0.1.0', main: 'expo-router/entry',
    dependencies: { ...expoPins, 'expo-crypto': project.expo.packages['expo-crypto'] },
    expo: { autolinking: { exclude: Object.keys(launcher) } },
  };
  return {
    name: 'rnbox-host', private: true, version: '0.1.0',
    dependencies: { react: profile.react, 'react-native': profile['react-native'], ...project.modules },
    devDependencies: tools,
  };
}

export async function autolink(root: string, platform: Platform, run: Run) {
  root = realpathSync.native(root);
  const cli = join(root, 'node_modules/@react-native-community/cli/build/bin.js');
  const invalid = () => nativeProblem(platform, 'PROJECT_INVALID', 'Не удалось прочитать autolinking проекта',
    'Проверьте вывод локальной команды react-native config.');
  let config;
  try {
    const { stdout } = await run(process.execPath, [cli, 'config'], { cwd: root });
    config = JSON.parse(stdout);
  } catch { throw invalid(); }
  if (config?.root !== root || config.reactNativePath !== join(root, 'node_modules/react-native') ||
      !config.dependencies || typeof config.dependencies !== 'object' || Array.isArray(config.dependencies)) throw invalid();
  const pkg = readManifest(join(root, 'package.json'));
  const declared = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
  const modules: Inputs = {};
  const nativeModules: NativeModules = {};
  const links: Inputs = {};
  for (const name of Object.keys(config.dependencies).sort()) {
    const dep = config.dependencies[name];
    if (!dep?.platforms || (dep.name !== undefined && dep.name !== name)) throw invalid();
    const native = dep.platforms[platform];
    if (native == null) continue;
    const rule = catalog.get(name);
    if (!rule) throw incompatible(platform, 'Обнаружен неизвестный модуль в autolinking');
    const dir = join(root, 'node_modules', name);
    if (!Object.hasOwn(declared, name) || dep.root !== dir || realpathSync.native(dir) !== dir) {
      throw incompatible(platform, 'Нужна локальная зависимость ' + name);
    }
    const { version, name: installedName, codegenConfig } = readManifest(join(dir, 'package.json'));
    if (installedName !== name || version !== rule.version || (native.version != null && native.version !== version)) {
      throw versionMismatch(platform, name, rule.version);
    }
    if (name === '@shopify/react-native-skia' && existsSync(join(dir, 'libs/.graphite'))) {
      throw incompatible(platform, 'Сборка Skia с Graphite вне профиля');
    }
    modules[name] = version;
    try {
      nativeModules[name] = nativeModule(root, dir, platform, native, version, codegenConfig, rule.requires?.slice() ?? []);
    } catch {
      throw incompatible(platform, 'Неверные пути или данные autolinking и Codegen для ' + name);
    }
    links[name] = canonical(native).replaceAll(root + '/', '<root>/');
  }
  await checkGraph(root, platform, modules);
  return { modules, native: nativeModules, autolinking: digest(canonical(links)) };
}

export function checkProjectOptions(root: string, platform: Platform, pkg: ReturnType<typeof readManifest>) {
  for (const key of ['reanimated', 'worklets']) {
    if (pkg[key]?.staticFeatureFlags !== undefined) {
      throw nativeProblem(platform, 'PROJECT_INCOMPATIBLE', key + '.staticFeatureFlags вне профиля сборки',
        'Используйте стандартные флаги библиотеки без переопределения в package.json.');
    }
  }
  if (pkg.codegenConfig || pkg.rnpm || pkg['react-native']?.assets ||
      readdirSync(root).some(f => /^react-native\.config\./.test(f))) {
    throw incompatible(platform, 'Пользовательские autolinking, ресурсы и codegen приложения не поддерживаются');
  }
}

// npm records physical locations, including nested Metro and Expo packages.
// Compare only dependencies used by this platform's native build and runtime.
function checkLock({ root, platform, expo, modules }: Project, pins: Inputs) {
  const path = join(root, 'package-lock.json');
  if (!existsSync(path)) return;
  if (realpathSync.native(path) !== path) throw incompatible(platform, 'Недопустимая ссылка package-lock.json');
  const lock = readManifest(path);
  if (![2, 3].includes(lock.lockfileVersion) || !lock.packages || typeof lock.packages !== 'object') {
    throw nativeProblem(platform, 'PROJECT_INVALID', 'Не удалось проверить package-lock.json',
      'Обновите lock-файл с помощью поддерживаемой версии npm.');
  }
  const manifest = join(root, 'package.json');
  const owner = expo ? expoMetroOwner(manifest) : metroOwner(manifest);
  const metro = dirname(createRequire(owner).resolve('metro/package.json'));
  const names = new Set([...Object.keys(pins), ...Object.keys(modules), ...Object.keys(nativeInputs({ platform, modules })),
    ...Object.keys(expo?.roots ?? {}), 'metro', '@react-native/codegen', '@react-native/gradle-plugin', 'hermes-compiler']);
  for (const name of names) {
    const dir = name === 'metro' ? metro : join(root, expo?.roots[name] ?? 'node_modules/' + name);
    const entry = lock.packages[relative(root, dir)];
    const installed = join(dir, 'package.json');
    if (!inside(root, dir) || !existsSync(installed) || realpathSync.native(installed) !== installed ||
        typeof entry?.version !== 'string' || entry.version !== readManifest(installed).version) {
      throw nativeProblem(platform, 'VERSION_MISMATCH', 'Установка ' + name + ' не соответствует package-lock.json',
        'Сверьте зависимости проекта и повторите npm ci.');
    }
  }
}

export async function inspectProject(path: string, platform: Platform, run: Run) {
  const root = realpathSync.native(path);
  const manifest = join(root, 'package.json');
  const pkg = readManifest(manifest);
  checkProjectOptions(root, platform, pkg);
  if (expoProject(pkg)) {
    const result = await inspectExpo(root, platform, run);
    checkLock(result.project, { ...expoPins, ...expoTools });
    return result;
  }
  const componentName = readManifest(join(root, 'app.json')).name;
  if (typeof componentName !== 'string' || !componentName.trim()) throw new Error('Не задано app.json.name');
  for (const f of ['index.js', 'metro.config.js', 'babel.config.js']) {
    if (!statSync(join(root, f), { throwIfNoEntry: false })?.isFile()) throw new Error('Не найден ' + f);
  }
  const versions = {
    react: profile.react, 'react-native': profile['react-native'], metro: profile.metro,
    '@react-native/metro-config': '0.88.2', '@react-native/babel-preset': '0.88.2', ...tools,
  };
  for (const [name, expected] of Object.entries(versions)) {
    let actual;
    try { actual = installedVersion(manifest, name); }
    catch { throw versionMismatch(platform, name, expected); }
    if (actual !== expected) throw versionMismatch(platform, name, expected);
  }
  const { modules, native, autolinking } = await autolink(root, platform, run);
  const project: Project = {
    root, platform, componentName, modules, native,
    features: {
      screens: !!modules['react-native-screens'], safeArea: !!modules['react-native-safe-area-context'],
      asyncStorage: !!modules['@react-native-async-storage/async-storage'],
    },
  };
  checkLock(project, versions);
  return { project, autolinking };
}
