import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { satisfies } from 'semver';
import { profile, readManifest } from '../project.js';
import type { Platform } from '../protocol.js';
import { nativeProblem } from './diagnostics.js';
import { inside } from './files.js';
import type { Inputs, Project } from './types.js';

interface Rule {
  version: string;
  requires?: string[];
  // Native sources and binaries resolved from a module, without their own CLI entry.
  inputs?: Partial<Record<Platform, Inputs>>;
}

const nitroCore = { 'nitro-core': '0.37.2' };
// Admission to the generator only. Runtime compatibility needs separate evidence per target.
export const catalog = new Map<string, Rule>([
  ['react-native-screens', { version: '4.31.0' }],
  ['react-native-safe-area-context', { version: '5.11.1' }],
  ['@react-native-async-storage/async-storage', { version: '2.2.0' }],
  ['react-native-nitro-modules', { version: '0.37.2', inputs: { android: nitroCore, ios: nitroCore } }],
  ['react-native-mmkv', { version: '4.3.2', requires: ['react-native-nitro-modules'] }],
  ['react-native-worklets', { version: '0.14.2' }],
  ['react-native-reanimated', { version: '4.8.1', requires: ['react-native-worklets'] }],
  ['react-native-gesture-handler', { version: '3.5.1' }],
  ['react-native-svg', { version: '15.16.2' }],
  ['@shopify/react-native-skia', { version: '2.14.0', inputs: {
    android: { 'react-native-skia-android': '154.0.0' },
    ios: { 'react-native-skia-apple-ios': '154.0.0', 'react-native-skia-apple-macos': '154.0.0',
      'react-native-skia-apple-tvos': '154.0.0' },
  } }],
]);

export function nativeInputs({ modules, platform }: Pick<Project, 'modules' | 'platform'>) {
  const packages: Inputs = {};
  for (const name of Object.keys(modules)) Object.assign(packages, catalog.get(name)?.inputs?.[platform]);
  return packages;
}

export function incompatible(platform: Platform, reason: string) {
  return nativeProblem(platform, 'PROJECT_INCOMPATIBLE', reason,
    'Сверьте локальные зависимости и вывод react-native config с профилем сборки.');
}

export function versionMismatch(platform: Platform, name: string, version: string) {
  return nativeProblem(platform, 'VERSION_MISMATCH', 'Для сборки требуется ' + name + '@' + version,
    'Проверьте версию пакета и диапазоны зависимостей, затем повторите установку.');
}

// Resolve package roots without requiring packages to export package.json. Stop at the app boundary.
function resolvePackage(root: string, owner: string, name: string, platform: Platform) {
  if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name)) throw incompatible(platform, 'Некорректное имя пакета');
  for (let dir = owner; inside(root, dir); dir = dirname(dir)) {
    if (dir !== root && basename(dir) === 'node_modules') continue;
    const path = join(dir, 'node_modules', name);
    if (existsSync(path)) {
      if (realpathSync.native(path) !== path) throw incompatible(platform, 'Найдена ссылка на внешний пакет');
      return path;
    }
    if (dir === root) break;
  }
}

// A published peer range can contain an invalid alternative (Bottom Sheet 5.2.14).
// Require a complete, valid matching comparator set without relaxing direct app pins.
function matches(version: string, range: unknown, peer: boolean) {
  if (typeof range !== 'string' || !range.trim()) return false;
  if (!peer) return satisfies(version, range);
  return range.split('||').some(part => part.trim() && satisfies(version, part));
}

// Walk installed dependencies once per physical package. A transitive native package must
// resolve to the exact same installation selected by the application's CLI.
export async function checkGraph(root: string, platform: Platform, modules: Inputs) {
  const inputs = nativeInputs({ modules, platform });
  const installed = join(root, 'node_modules');
  const queue = new Set([root]);
  let count = 0;
  for (const dir of queue) {
    // Keep the daemon responsive during inspection of large dependency graphs.
    if (++count % 32 === 0) await setImmediate();
    const manifest = readManifest(join(dir, 'package.json'));
    const rule = dir === root ? undefined : catalog.get(manifest.name);
    if (dir !== root && manifest.codegenConfig && !rule && manifest.name !== 'react-native') {
      throw incompatible(platform, 'Обнаружен Codegen вне профиля autolinking');
    }
    const deps = { ...manifest.peerDependencies, ...(dir === root && manifest.devDependencies),
      ...manifest.dependencies, ...manifest.optionalDependencies };
    for (const name of [...(rule?.requires ?? []), ...Object.keys(rule?.inputs?.[platform] ?? {})]) {
      if (!Object.hasOwn(deps, name) || !resolvePackage(root, dir, name, platform)) {
        throw incompatible(platform, 'Не найдена обязательная зависимость ' + name);
      }
    }
    for (const [name, range] of Object.entries(deps)) {
      const path = resolvePackage(root, dir, name, platform);
      const linked = catalog.get(name);
      const input = Object.hasOwn(inputs, name) ? inputs[name] : undefined;
      if (!path) {
        if (linked && !manifest.peerDependenciesMeta?.[name]?.optional && !manifest.optionalDependencies?.[name]) {
          throw incompatible(platform, 'Отсутствует нативная зависимость ' + name);
        }
        continue;
      }
      if (linked || input || name === 'react-native') {
        if (path !== join(installed, name) || (linked && !Object.hasOwn(modules, name))) {
          throw incompatible(platform, 'Пакет не совпадает с autolinking проекта — ' + name);
        }
        const expected = linked?.version ?? input ?? profile['react-native'];
        const pkg = readManifest(join(path, 'package.json'));
        const peer = dir !== root && manifest.peerDependencies?.[name] === range;
        if (pkg.name !== name || pkg.version !== expected || !matches(expected, range, peer)) {
          throw versionMismatch(platform, name, expected);
        }
      } else if (!queue.has(path)) {
        if (existsSync(join(path, platform)) ||
            (platform === 'ios' && readdirSync(path).some(f => /\.podspec(\.json)?$/.test(f)))) {
          throw incompatible(platform, 'Обнаружен нативный пакет вне профиля autolinking');
        }
        if (!existsSync(join(path, 'package.json'))) continue;
      }
      queue.add(path);
    }
  }
}
