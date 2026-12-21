import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { Platform } from './protocol.js';
import { satisfies } from 'semver';

export const profile = {
  node: '26.13.1', npm: '11.20.0',
  'react-native': '0.88.2', react: '19.3.0', metro: '0.87.3',
};

export function readManifest(path: string) {
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid manifest ' + path);
  return data;
}

// Resolve Metro through Expo's adapter even if npm also installed RN's copy at the root.
export function expoMetroOwner(manifest: string) {
  const expo = createRequire(manifest).resolve('expo/package.json');
  return createRequire(expo).resolve('@expo/metro/package.json');
}

export function metroOwner(manifest: string) {
  const rn = createRequire(createRequire(manifest).resolve('react-native/package.json'));
  return rn.resolve('@react-native/community-cli-plugin/package.json');
}

export function installedVersion(manifest: string, name: string): string {
  const owner = name === 'metro' ? metroOwner(manifest) : manifest;
  const parent = readManifest(owner);
  const range = parent.dependencies?.[name] ?? parent.devDependencies?.[name];
  if (!range) throw new Error(name + ' is missing from the dependencies of ' + owner);
  const path = createRequire(owner).resolve(name + '/package.json');
  const pkg = readManifest(path);
  if (pkg.name !== name || typeof pkg.version !== 'string') throw new Error('Invalid package ' + path);
  if (typeof range !== 'string' || !satisfies(pkg.version, range)) {
    throw new Error(`Version ${pkg.version} does not match package.json (${range})`);
  }
  return pkg.version;
}

const relayProfile = {
  react: profile.react, 'react-native': profile['react-native'], metro: profile.metro,
  'react-native-screens': '4.31.0', 'react-native-safe-area-context': '5.11.1',
  '@react-native-async-storage/async-storage': '2.2.0',
  '@react-native/metro-config': '0.88.2', '@react-native/babel-preset': '0.88.2',
};

export function relayProject(path: string, platform: Platform = 'android') {
  const root = realpathSync(path);
  const manifest = join(root, 'package.json');
  const project = readManifest(manifest);
  for (const [name, expected] of Object.entries(relayProfile)) {
    const actual = installedVersion(manifest, name);
    if (actual !== expected) throw new Error(`Expected ${name} version ${expected}, found ${actual}`);
  }
  for (const name of Object.keys(project.dependencies ?? {})) {
    if (Object.hasOwn(relayProfile, name)) continue;
    // Search Node's ancestor paths too, including packages that hide package.json via exports.
    const dir = createRequire(manifest).resolve.paths(name)?.map(base => join(base, name))
      .find(path => statSync(path, { throwIfNoEntry: false })?.isDirectory());
    if (!dir) throw new Error('Missing dependency ' + name);
    if (statSync(join(dir, platform), { throwIfNoEntry: false })?.isDirectory() ||
        (platform === 'ios' && readdirSync(dir).some(file => /\.podspec(\.json)?$/.test(file)))) {
      throw new Error(`Native module outside the profile for ${platform}: ${name}`);
    }
  }
  for (const file of ['index.js', 'babel.config.js', 'metro.config.js']) {
    if (!statSync(join(root, file), { throwIfNoEntry: false })?.isFile()) throw new Error('Missing ' + join(root, file));
  }
  const componentName: unknown = readManifest(join(root, 'app.json')).name;
  if (typeof componentName !== 'string' || !componentName.trim()) throw new Error('Missing app.json.name');
  return { root, componentName, platform };
}
