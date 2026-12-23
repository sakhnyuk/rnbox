import { lstatSync, readFileSync, realpathSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative } from 'node:path';
import { satisfies } from 'semver';
import { installedVersion, profile } from '../project.js';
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

// Recognize a small JS grammar without loading the app's Babel or Metro config.
export function syntax(source: string) {
  const token = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|'[^'\\\r\n]*'|"[^"\\\r\n]*"|[\w$]+|=>|[.,():={};\[\]]/y;
  const result: string[] = [];
  while (token.lastIndex < source.length) {
    const part = token.exec(source)?.[0];
    requireMatch(part);
    if (/^\s|^\//.test(part)) continue;
    result.push(part.startsWith("'") ? JSON.stringify(part.slice(1, -1)) : part);
  }
  return result.join(' ');
}

const extensions = ['js', 'jsx', 'ts', 'tsx', 'json'];
function candidates(base: string) {
  return ['', '.android', '.ios', '.native'].flatMap(os => extensions.map(ext => base + os + '.' + ext));
}

function entry(files: Files) {
  const name = JSON.parse(files.read('app.json')).name;
  requireMatch(typeof name === 'string' && /^[\w.-]+$/.test(name));
  const source = syntax(files.read('index.js'));
  const registration = /^import \{ AppRegistry \} from "react-native"(?: ;)? import (\w+) from "\.\/([\w./-]+)"(?: ;)? import \{ name as (\w+) \} from "\.\/app\.json"(?: ;)? AppRegistry \. registerComponent \( \3 , \( \) => \1 \)(?: ;)?$/;
  const local = registration.exec(source)?.[2];
  requireMatch(local && local.split('/').every(segment => /^[\w-]+(?:\.[\w-]+)*$/.test(segment)));
  // Limit the first profile to one direct component file, without platform overrides.
  // Match actual spelling even on case-insensitive filesystems (App.tsx vs app.json).
  const siblings = new Set(files.list(dirname(local)));
  const path = one([local, ...candidates(local)].filter(p => siblings.has(basename(p))));
  requireMatch(!/\.(native|ios|android)\.[^.]+$/.test(path) && /\.[jt]sx?$/.test(path) &&
    lstatSync(files.path(path)).isFile());
  requireMatch(one(candidates('index').filter(p => files.exists(p))) === 'index.js');
  return name;
}

function metro(files: Files, manifest: string) {
  const source = syntax(files.read('metro.config.js'));
  const standard = /^const \{ (?:getDefaultConfig , mergeConfig|mergeConfig , getDefaultConfig) \} = require \( "@react-native\/metro-config" \)(?: ;)? const (\w+) = \{ \}(?: ;)? module \. exports = mergeConfig \( getDefaultConfig \( __dirname \) , \1 \)(?: ;)?$/;
  requireMatch(standard.test(source));
  const app = createRequire(manifest);
  const owner = app.resolve('@react-native/metro-config/package.json');
  const transformer = '@react-native/metro-babel-transformer';
  requireMatch(installedVersion(owner, transformer) === profile['react-native']);
  const path = relative(files.root, createRequire(app.resolve('@react-native/metro-config')).resolve(transformer));
  requireMatch(path.startsWith('node_modules/') && lstatSync(files.path(path)).isFile());
  return path;
}

export function javascript(files: Files, checks: Check[]): JSInput | undefined {
  const manifest = join(files.root, 'package.json');
  const pkg = checked(checks, 'project', 'Could not verify a bare project.', 'Check package.json and the entry point.', () => {
    const pkg = JSON.parse(files.read('package.json'));
    requireMatch(pkg?.dependencies && typeof pkg.dependencies === 'object' && !Array.isArray(pkg.dependencies));
    if (pkg.dependencies.expo) return pkg;
    requireMatch((pkg.main === undefined || pkg.main === 'index.js') && !pkg.dependencies?.expo && !pkg.babel && !pkg.metro);
    return pkg;
  });
  if (!pkg) return;
  if (pkg.dependencies.expo) return checked(checks, 'expo', 'Could not verify an Expo development build.',
    'Check installed SDK 58 or 59, Router entry, dev client, Hermes, Fabric, static app.json and standard Expo Metro and Babel settings.',
    () => expoJavascript(files));
  const rn = profile['react-native'];
  const versions = { 'react-native': rn, react: profile.react, metro: profile.metro,
    '@react-native/metro-config': rn, '@react-native/babel-preset': rn };
  for (const [name, version] of Object.entries(versions)) {
    checked(checks, name, 'Could not verify the version of ' + name + ' ' + version + '.',
      'Compare the manifest with the installed dependencies.', () => {
        const actual = installedVersion(manifest, name);
        requireMatch(actual === version);
        return actual;
      });
  }
  checked(checks, 'dependencies', 'Could not verify installation of the remaining app dependencies.',
    'Compare node_modules with dependencies in package.json.', () => {
      // Native packages may hide package.json through exports. They do not
      // need to exist in the Managed host catalog for an Embedded build.
      for (const [name, range] of Object.entries(pkg.dependencies)) {
        if (Object.hasOwn(versions, name)) continue;
        requireMatch(/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) && typeof range === 'string');
        const dep = JSON.parse(files.read('node_modules/' + name + '/package.json'));
        requireMatch(dep.name === name && typeof dep.version === 'string' && satisfies(dep.version, range));
      }
    });
  const component = checked(checks, 'entry', 'Could not verify component registration.',
    'Check index.js and app.json.', () => entry(files));
  const transformer = checked(checks, 'transformer', 'Could not verify the standard Metro transformer.',
    'Check metro.config.js and @react-native/metro-config dependencies.', () => metro(files, manifest));
  checked(checks, 'babel', 'Could not verify the standard Babel preset.', 'Check babel.config.js.', () => {
    const source = files.read('babel.config.js');
    requireMatch(/^module \. exports = \{ presets : \[ "module:@react-native\/babel-preset"(?: ,)? \](?: ,)? \}(?: ;)?$/.test(syntax(source)));
  });
  if (component && transformer && checks.every(check => check.state === 'confirmed')) {
    return { entry: 'index.js', component, metro: 'metro.config.js', transformer };
  }
}
