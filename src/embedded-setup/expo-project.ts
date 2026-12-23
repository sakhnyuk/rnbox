import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { expoPluginPath, type ExpoProfile, type JSInput } from './contracts.js';
import { commonJSConfig, type Files, matchesManifest, requireMatch, sourceFile } from './project.js';

const plugin = './' + expoPluginPath;

// Locate the closing delimiter without serializing user data or matching text in strings.
export function registration(before: string) {
  const config = JSON.parse(before);
  const { expo } = config;
  requireMatch(expo && typeof expo === 'object' && !Array.isArray(expo) && typeof expo.name === 'string' && expo.name &&
    typeof expo.slug === 'string' && expo.slug);
  const plugins = expo.plugins;
  requireMatch(plugins === undefined || (Array.isArray(plugins) && plugins.every(value => {
    const name = Array.isArray(value) ? value[0] : value;
    return typeof name === 'string' && !/\.rnbox|expo-plugin\.cjs/i.test(name);
  })));
  const stack: { key: string; keys: Set<string> }[] = [];
  let key = '', offset = -1;
  for (const match of before.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}\[\]]/g)) {
    const [token, colon] = match;
    if (colon) {
      key = JSON.parse(token.slice(0, -colon.length));
      const keys = stack.at(-1)!.keys;
      requireMatch(!keys.has(key));
      keys.add(key);
    } else if (token === '{' || token === '[') {
      stack.push({ key, keys: new Set() });
      key = '';
    } else if (token === '}' || token === ']') {
      if (stack[1]?.key === 'expo' && (plugins === undefined ? stack.length === 2 :
        stack.length === 3 && stack[2]?.key === 'plugins' && token === ']')) offset = match.index;
      stack.pop();
    } else key = '';
  }
  requireMatch(offset > 0);
  const value = JSON.stringify(plugin);
  const block = plugins === undefined ? ',"plugins":[' + value + ']' : (plugins.length ? ',' : '') + value;
  const after = before.slice(0, offset) + block + before.slice(offset);
  requireMatch(JSON.parse(after).expo.plugins.at(-1) === plugin);
  return { expo, after, block };
}

// JSON formatters and later plugin edits can move the separating comma. Only
// accept a subtraction whose parsed result differs by this one registration.
export function unregister(text: string, block: string) {
  const expected = JSON.parse(text);
  const plugins = expected.expo.plugins;
  requireMatch(Array.isArray(plugins) && plugins.filter(value => value === plugin).length === 1);
  plugins.splice(plugins.indexOf(plugin), 1);
  const token = JSON.stringify(plugin);
  const at = text.indexOf(token);
  requireMatch(at >= 0 && at === text.lastIndexOf(token));
  if (text.includes(block) && (block.startsWith(',"plugins":') || block.startsWith(',') || !plugins.length)) {
    const original = text.replace(block, '');
    if (block.startsWith(',"plugins":')) delete expected.expo.plugins;
    registration(original);
    requireMatch(isDeepStrictEqual(JSON.parse(original), expected));
    return original;
  }
  let prefix = text.slice(0, at);
  let suffix = text.slice(at + token.length);
  if (/,\s*$/.test(prefix)) prefix = prefix.replace(/,(\s*)$/, '$1');
  else suffix = suffix.replace(/^(\s*),/, '$1');
  const result = prefix + suffix;
  registration(result);
  requireMatch(isDeepStrictEqual(JSON.parse(result), expected));
  return result;
}

const packageFile = (name: string) => 'node_modules/' + name + '/package.json';
const isPackage = /^(?:@[\w.-]+\/)?[\w.-]+$/;

// Follow the order in @expo/config: main, then a root index, then expo/AppEntry.
function expoEntry(files: Files, main: unknown) {
  requireMatch(main === undefined || (typeof main === 'string' && main));
  const path = String(main ?? (files.list('.').some(name => /^index\.[cm]?[jt]sx?$/.test(name)) ? 'index' : 'expo/AppEntry'))
    .replace(/^\.\//, '');
  const isModule = /^(?:expo|expo-router)\//.test(path) && !files.exists(path.split('/')[0]!);
  return sourceFile(files, isModule ? 'node_modules/' + path : path);
}

export function expoInputs(files: Files) {
  const pkg = JSON.parse(files.read('package.json'));
  return [expoEntry(files, pkg.main), ...new Set([...Object.keys(pkg.dependencies), 'babel-preset-expo', '@expo/metro-config',
    '@expo/metro', 'metro'].map(packageFile))].sort();
}

// Detect dynamic config by name and never evaluate it. It can replace the
// plugin list, so a registration in app.json would prove nothing.
// Expo also accepts root-level fields in app.json, which have no plugin list to extend.
const isDynamic = (files: Files) => !files.exists('app.json') || !JSON.parse(files.read('app.json')).expo ||
  files.list('.').some(name => /^app\.config\.[cm]?[jt]s$/.test(name));

function staticConfig(files: Files, profile: ExpoProfile) {
  const { sdk } = profile;
  const { expo } = registration(files.read('app.json'));
  for (const config of [expo, expo.android, expo.ios]) {
    if (config === undefined) continue;
    requireMatch(config && typeof config === 'object' && !Array.isArray(config) &&
      (config.jsEngine === undefined || config.jsEngine === 'hermes') &&
      (config.newArchEnabled === undefined || config.newArchEnabled === true));
  }
  requireMatch(!expo.experiments?.reactServerComponent && !expo.experiments?.reactServerFunctions);
  if (expo.sdkVersion !== undefined) requireMatch(String(expo.sdkVersion).startsWith(sdk + '.'));
  if (expo.ios?.useCocoaPods !== undefined) {
    requireMatch(typeof expo.ios.useCocoaPods === 'boolean' && (sdk === 59 || expo.ios.useCocoaPods));
    profile.useCocoaPods = expo.ios.useCocoaPods;
  }
  for (const [field, value] of [['androidPackage', expo.android?.package], ['iosBundleIdentifier', expo.ios?.bundleIdentifier]] as const) {
    if (value === undefined) continue;
    requireMatch(typeof value === 'string' && /^[\w-]+(?:\.[\w-]+)+$/.test(value));
    profile[field] = value;
  }
}

export function expoJavascript(files: Files): JSInput {
  const pkg = JSON.parse(files.read('package.json'));
  requireMatch(!pkg.metro && pkg.type !== 'module');
  const versions = new Map<string, string>();
  for (const path of expoInputs(files)) {
    if (!path.endsWith('/package.json')) continue;
    const name = path.slice('node_modules/'.length, -'/package.json'.length);
    requireMatch(isPackage.test(name));
    versions.set(name, matchesManifest(JSON.parse(files.read(path)), name,
      pkg.dependencies[name] ?? pkg.devDependencies?.[name] ?? '*'));
  }
  const sdk = Number(versions.get('expo')?.split('.')[0]);
  requireMatch(sdk === 58 || sdk === 59);
  for (const name of ['expo-router', 'expo-dev-client', '@expo/metro-config', 'babel-preset-expo'])
    requireMatch((versions.get(name) ?? (name in pkg.dependencies ? '' : sdk + '.')).startsWith(sdk + '.'));
  const reactNative = versions.get('react-native');
  requireMatch(reactNative && reactNative.startsWith(sdk === 58 ? '0.88.' : '0.89.') &&
    versions.get('react')?.startsWith('19.3.') && /^0\.8[78]\./.test(versions.get('metro') ?? ''));
  const profile: ExpoProfile = { sdk, reactNative };
  if (isDynamic(files)) {
    profile.manualReplay = true;
    // Without readable config, the generated project decides the manager.
    if (sdk === 59 && files.exists('ios/ReactNativeSPM')) profile.useCocoaPods = false;
  } else staticConfig(files, profile);
  const metro = 'metro.config.js';
  requireMatch(!files.list('.').some(name => /^(?:\.metro|metro\.config\.)/i.test(name) && name !== metro));
  if (files.exists(metro)) commonJSConfig(files, metro);
  const owner = createRequire(join(files.root, 'package.json')).resolve('expo/metro-config');
  requireMatch(owner === files.path('node_modules/expo/metro-config.js'));
  const transformer = relative(files.root, createRequire(owner).resolve('@expo/metro-config/babel-transformer'));
  requireMatch(transformer.startsWith('node_modules/@expo/metro-config/') && files.read(transformer));
  return { entry: expoEntry(files, pkg.main), component: 'main', metro, transformer, expo: profile };
}

export const expoMetro = "const { getDefaultConfig } = require('expo/metro-config');\n" +
  "module.exports = require('./.rnbox/embedded/worker.cjs').withDevTools(getDefaultConfig(__dirname), { projectRoot: __dirname });\n";
