import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { satisfies } from 'semver';
import { z } from 'zod';
import { expoMetroOwner, profile, readManifest } from '../../project.js';
import type { Platform } from '../../protocol.js';
import { versionMismatch } from '../catalog.js';
import { nativeProblem } from '../diagnostics.js';
import { inside } from '../files.js';

export const expoPins = {
  expo: '58.1.4', react: profile.react, 'react-dom': profile.react, 'react-native': profile['react-native'],
  'expo-router': '58.1.1', 'expo-dev-client': '58.0.23', 'expo-localization': '58.0.5',
  'expo-linking': '58.0.17', 'expo-constants': '58.0.16', 'expo-status-bar': '58.0.6',
  'react-native-screens': '4.31.0', 'react-native-safe-area-context': '5.11.1',
  'react-native-gesture-handler': '3.3.0', 'react-native-reanimated': '4.7.1', 'react-native-worklets': '0.13.3',
};
export const expoTools = {
  '@expo/plist': '0.10.2', 'expo-modules-macros': '0.33.0',
  'expo-modules-autolinking': '58.1.0', '@expo/config-plugins': '58.0.14', '@expo/config': '58.0.13',
  '@expo/metro': '58.1.1', '@expo/metro-config': '58.0.28', 'babel-preset-expo': '58.0.31',
};
export const expoMetro = '0.88.2';
export const cryptoVersion = '58.0.9';

export function expoProject(pkg: Record<string, any>) {
  return pkg.main === 'expo-router/entry' || pkg.dependencies?.expo !== undefined || pkg.devDependencies?.expo !== undefined;
}

const text = z.string().trim().min(1);
const plugins = [z.literal('expo-router'), z.literal('expo-dev-client')] as const;
const localization = z.tuple([z.literal('expo-localization'), z.strictObject({ supportsRTL: z.boolean() })]);
const config = (extended: boolean) => z.strictObject({
  name: text, slug: text, scheme: text, version: text,
  android: z.strictObject({ package: text }), ios: z.strictObject({ bundleIdentifier: text }),
  plugins: extended ? z.tuple([...plugins, localization]) : z.tuple(plugins),
});
export type ExpoConfig = z.infer<ReturnType<typeof config>>;

export function unsupported(platform: Platform, reason: string) {
  return nativeProblem(platform, 'PROJECT_INCOMPATIBLE', reason,
    'Use Expo SDK 58 before prebuild with a static app.json and modules supported by RNBox.');
}

export function checkExpo(root: string, platform: Platform, env: NodeJS.ProcessEnv = process.env) {
  // Validate before starting autolinking, including on a potential cache hit.
  if (Object.keys(env).some(name => env[name] !== undefined &&
      /^(RNS_|EX_DEV_CLIENT_|EXPO_USE_|EXPO_PRECOMPILED_|EXPO_MODULES_|EXPO_AUTOLINKING_|EXPO_CUSTOM_BUILD_ROOT$|PROJECT_ROOT$|IS_REANIMATED_|IS_WORKLETS_|GH_EXAMPLE_APP_NAME$)/.test(name))) {
    throw nativeProblem(platform, 'PROJECT_INCOMPATIBLE', 'Detected overrides for Expo or native module build settings',
      'Remove Expo, Screens, Reanimated, Worklets and Gesture Handler overrides from the RNBox environment.');
  }
  root = realpathSync.native(root);
  const pkg = readManifest(join(root, 'package.json'));
  if (pkg.main !== 'expo-router/entry') throw unsupported(platform, 'Expected main = expo-router/entry');
  if (pkg.expo !== undefined || ['android', 'ios', 'modules'].some(dir => existsSync(join(root, dir))) ||
      readdirSync(root).some(name => /^app\.config\./.test(name))) {
    throw unsupported(platform, 'Native directories, local modules and Expo overrides are outside the profile');
  }
  const app = readManifest(join(root, 'app.json'));
  // Select the tuple before parsing so nested option errors keep their exact
  // paths instead of becoming a union error at expo.plugins.
  const entries = app.expo?.plugins;
  const schema = config(Array.isArray(entries) && entries.length > 2);
  const result = z.strictObject({ expo: schema }).safeParse(app);
  if (!result.success) {
    // A misspelled option also produces a missing-field error for the expected key.
    const issues = result.error.issues;
    const issue = issues.find(item => item.code === 'unrecognized_keys') ?? issues[0]!;
    const fields = [...issue.path, ...(issue.code === 'unrecognized_keys' ? [issue.keys[0]] : [])];
    const path = fields.map(key => typeof key === 'number' ? '[' + key + ']' :
      '.' + (typeof key === 'string' && /^[a-zA-Z][\w-]{0,47}$/.test(key) ? key : '?')).join('').slice(1);
    const detail = path.startsWith('expo.plugins')
      ? '. Expected expo-router and expo-dev-client without options, optionally followed by expo-localization with supportsRTL' : '';
    throw unsupported(platform, 'Unsupported or invalid app.json field — ' + path + detail);
  }
  if (!statSync(join(root, 'src/app/_layout.tsx'), { throwIfNoEntry: false })?.isFile()) {
    throw unsupported(platform, 'Expo Router requires src/app/_layout.tsx');
  }
  for (const file of ['metro.config.js', 'babel.config.js']) {
    if (!statSync(join(root, file), { throwIfNoEntry: false })?.isFile()) throw unsupported(platform, 'Missing ' + file);
  }
  for (const [name, expected] of Object.entries(expoTools)) {
    const path = join(root, 'node_modules', name, 'package.json');
    const actual = existsSync(path) && realpathSync.native(path) === path ? readManifest(path) : undefined;
    if (actual?.name !== name || actual.version !== expected) {
      throw versionMismatch(platform, name, expected);
    }
  }
  const pins = { ...expoPins, ...(Object.hasOwn(pkg.dependencies ?? {}, 'expo-crypto') && { 'expo-crypto': cryptoVersion }) };
  for (const [name, expected] of Object.entries(pins)) {
    const path = join(root, 'node_modules', name, 'package.json');
    const range = pkg.dependencies?.[name];
    if (typeof range !== 'string' || !satisfies(expected, range) || !existsSync(path) || realpathSync.native(path) !== path) {
      throw versionMismatch(platform, name, expected);
    }
    const actual = readManifest(path);
    if (actual.name !== name || actual.version !== expected) throw versionMismatch(platform, name, expected);
  }
  try {
    const owner = expoMetroOwner(join(root, 'package.json'));
    const metro = createRequire(owner).resolve('metro/package.json');
    if (owner !== join(root, 'node_modules/@expo/metro/package.json') || !inside(root, metro) || readManifest(metro).version !== expoMetro) throw new Error();
  } catch { throw versionMismatch(platform, 'metro (via @expo/metro)', expoMetro); }
  return result.data.expo;
}
