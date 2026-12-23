import { lstatSync, readFileSync, realpathSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative } from 'node:path';
import { satisfies, validRange } from 'semver';
import { installedVersion } from '../project.js';
import { expoJavascript } from './expo-project.js';
import type { Check, JSInput } from './contracts.js';

export function requireMatch(condition: unknown): asserts condition {
  if (!condition) throw new Error('UNRECOGNIZED_INPUT');
}

export function one<T>(list: T[]): T {
  requireMatch(list.length === 1);
  return list[0]!;
}

export function checked<T>(checks: Check[], name: string, reason: string, hint: string, read: () => T) {
  try {
    const result = read();
    checks.push({ name, state: 'confirmed', ...(typeof result === 'string' && { value: result }) });
    return result;
  } catch {
    // Parser diagnostics, file contents and paths may contain private data.
    checks.push({ name, state: 'limited', reason, hint });
    return undefined;
  }
}

export class Files {
  constructor(readonly root: string) {}

  path(file: string) {
    requireMatch(/^[\w@.-]+(?:\/[\w@.-]+)*$/.test(file) && !file.split('/').some(p => p === '.' || p === '..'));
    const path = join(this.root, file);
    requireMatch(realpathSync(path) === path);
    return path;
  }

  read(file: string) {
    const path = this.path(file);
    const stat = lstatSync(path);
    requireMatch(stat.isFile() && stat.size <= 4 * 1024 * 1024);
    return readFileSync(path, 'utf8');
  }

  exists(file: string) {
    return !!lstatSync(join(this.root, file), { throwIfNoEntry: false });
  }

  list(dir: string) {
    return readdirSync(dir === '.' ? this.root : this.path(dir)).sort();
  }
}

// Compare registry ranges only. Workspace, file, git, catalog and alias
// specifiers name a source, and the package manager already resolved it.
export function matchesManifest(dep: { name?: unknown; version?: unknown }, name: string, range: unknown) {
  requireMatch(typeof range === 'string' && typeof dep.version === 'string');
  if (validRange(range)) requireMatch(dep.name === name && satisfies(dep.version, range, { includePrerelease: true }));
  return dep.version;
}

const extensions = ['ts', 'tsx', 'mjs', 'js', 'jsx', 'cjs', 'json'];
// Resolve an extensionless module to one file. A platform override would make
// the evaluated entry differ between platforms, so reject it.
export function sourceFile(files: Files, path: string) {
  const known = /^(.*)\.[cm]?[jt]sx?$/.exec(path);
  const base = known?.[1] ?? path;
  const dir = dirname(base);
  // Match actual spelling even on case-insensitive filesystems (App.tsx vs app.json).
  const siblings = new Set(files.list(dir));
  requireMatch(!['.android', '.ios', '.native'].some(os => extensions.some(ext => siblings.has(basename(base) + os + '.' + ext))));
  const found = known ? path : one(extensions.map(ext => base + '.' + ext).filter(p => siblings.has(basename(p))));
  requireMatch(siblings.has(basename(found)) && lstatSync(files.path(found)).isFile());
  return found;
}

// Metro and Babel settings belong to the project. Only locate the export that
// the installer extends, without loading or interpreting the rest.
export function commonJSConfig(files: Files, path: string) {
  requireMatch(/(?:^|;)[ \t]*module\s*\.\s*exports\s*=(?!=)/m.test(files.read(path)));
}

function entry(files: Files) {
  requireMatch(sourceFile(files, 'index') === 'index.js');
  const source = files.read('index.js').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/[^\n]*/gm, '');
  // The name links JS to the native entry points, which are checked separately.
  const names = [...source.matchAll(/\bregisterComponent\s*\(\s*(?:(['"`])([\w.-]+)\1|[\w$.]+)\s*,/g)]
    .map(match => match[2] ?? JSON.parse(files.read('app.json')).name);
  const name = one([...new Set(names)]);
  requireMatch(typeof name === 'string' && /^[\w.-]+$/.test(name));
  return name;
}

function metro(files: Files, manifest: string) {
  commonJSConfig(files, 'metro.config.js');
  const app = createRequire(manifest);
  const path = relative(files.root, createRequire(app.resolve('@react-native/metro-config')).resolve('@react-native/metro-babel-transformer'));
  requireMatch(path.startsWith('node_modules/') && lstatSync(files.path(path)).isFile());
  return path;
}

export function javascript(files: Files, checks: Check[]): JSInput | undefined {
  const manifest = join(files.root, 'package.json');
  const pkg = checked(checks, 'project', 'Could not verify a bare project.', 'Check package.json and the entry point.', () => {
    const pkg = JSON.parse(files.read('package.json'));
    requireMatch(pkg?.dependencies && typeof pkg.dependencies === 'object' && !Array.isArray(pkg.dependencies));
    if (pkg.dependencies.expo) return pkg;
    requireMatch((pkg.main === undefined || pkg.main === 'index.js') && !pkg.metro);
    return pkg;
  });
  if (!pkg) return;
  if (pkg.dependencies.expo) return checked(checks, 'expo', 'Could not verify an Expo development build.',
    'Check installed SDK 58 or 59, React 19.3, the package.json main entry, Hermes, Fabric and a CommonJS Metro config.',
    () => expoJavascript(files));
  // Patch releases keep the source markers used by the instrumentation. Missing
  // markers disable only the affected operation, which live status reports.
  const versions = { 'react-native': '0.88.x', react: '19.3.x', metro: '0.87.x || 0.88.x' };
  for (const [name, version] of Object.entries(versions)) {
    checked(checks, name, 'Could not verify the version of ' + name + ' ' + version + '.',
      'Compare the manifest with the installed dependencies.', () => {
        const actual = installedVersion(manifest, name);
        requireMatch(satisfies(actual, version));
        return actual;
      });
  }
  checked(checks, 'dependencies', 'Could not verify installation of the remaining app dependencies.',
    'Compare node_modules with dependencies in package.json.', () => {
      // Native packages may hide package.json through exports. They do not
      // need to exist in the Managed host catalog for an Embedded build.
      for (const [name, range] of Object.entries(pkg.dependencies)) {
        if (Object.hasOwn(versions, name)) continue;
        requireMatch(/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name));
        matchesManifest(JSON.parse(files.read('node_modules/' + name + '/package.json')), name, range);
      }
    });
  const component = checked(checks, 'entry', 'Could not verify component registration.',
    'Check index.js and app.json.', () => entry(files));
  const transformer = checked(checks, 'transformer', 'Could not locate the Metro config export.',
    'Assign the config to module.exports in metro.config.js and install @react-native/metro-config.', () => metro(files, manifest));
  if (component && transformer && checks.every(check => check.state === 'confirmed')) {
    return { entry: 'index.js', component, metro: 'metro.config.js', transformer };
  }
}
