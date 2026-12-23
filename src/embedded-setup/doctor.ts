import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { profile } from '../project.js';
import { checkSdk } from '../doctor.js';
import { nativeTools } from '../diagnostics-android/environment.js';
import type { Platform } from '../protocol.js';
import { android } from './android.js';
import { ios } from './ios.js';
import { checked, Files, javascript } from './project.js';
import { capabilities, type Check, type NativeDiscovery, type NativeInput, type Observations, type PlatformReport, type Report } from './contracts.js';

export interface AnalyzeOptions {
  project: string;
  devices?: Partial<Record<Platform, string>>;
}

function device(requested?: string, available?: string[]): Check {
  const name = 'device';
  if (!available) return { name, state: 'unknown', reason: 'Device list unavailable.', hint: 'Check the device before launch.' };
  if (requested !== undefined && !available.includes(requested)) {
    return { name, state: 'limited', reason: 'Selected device unavailable.', hint: 'Check the specified device ID.' };
  }
  if (available.length === 0) return { name, state: 'limited', reason: 'No devices available.', hint: 'Prepare a device.' };
  if (requested === undefined && available.length !== 1) {
    return { name, state: 'limited', reason: 'Multiple devices available.', hint: 'Specify a single device explicitly.' };
  }
  return { name, state: 'confirmed', value: requested === undefined ? 'unique' : 'explicit' };
}

function tool(name: string, value: string | undefined, expected?: string): Check {
  if (!value) return { name, state: 'unknown', reason: 'Version unverified.', hint: 'Check ' + name + ' before building.' };
  if (!/^\d+(?:\.\d+){0,3}$/.test(value) || (expected && value !== expected)) {
    return { name, state: 'limited', reason: 'Could not verify the tool version.', hint: 'Compare ' + name + ' with the profile.' };
  }
  return { name, state: 'confirmed', value };
}

function javaVersion() {
  try {
    const home = process.env.JAVA_HOME || '/opt/homebrew/opt/openjdk@21';
    const bin = realpathSync(join(home, 'bin/java'));
    const release = readFileSync(join(dirname(bin), '../release'), 'utf8');
    return /^JAVA_VERSION="([\d.]+)"/m.exec(release)?.[1];
  } catch { return undefined; }
}

// No probing a device, spawning build tools or starting a listener on behalf of doctor.
export async function analyzeEmbedded(options: AnalyzeOptions, observations: Observations = {}): Promise<Report> {
  return analyzeFiles(new Files(realpathSync(options.project)), options, observations);
}

export function analyzeFiles(files: Files, options: AnalyzeOptions, observations: Observations = {}): Report {
  const checks: Check[] = [];
  const js = javascript(files, checks);
  const { tools } = observations;
  const npm = tools?.npm ?? /^npm\/([\d.]+)\b/.exec(process.env.npm_config_user_agent ?? '')?.[1];
  const environment = [tool('node', process.versions.node, profile.node), tool('npm', npm, profile.npm)];
  function platform<T extends NativeInput>(os: Platform, read: NativeDiscovery<T>,
    environment: Check[]): PlatformReport<T> {
    const checks: Check[] = [];
    const expo = js?.expo;
    if (expo && !files.exists(os)) checks.push({ name: 'prebuild', state: 'limited',
      reason: 'The native project has not been generated.', hint: 'Run expo prebuild --platform ' + os + ' explicitly, then rerun doctor.' });
    const input = checks.length ? undefined : read(files, checks, js?.component, expo);
    if (expo && input && !('expo' in input)) checks.push({ name: 'expo', state: 'limited',
      reason: 'Unrecognized Expo native layout.', hint: 'Check the generated project.' });
    return {
      checks, environment, ...(input && { input }),
      device: device(options.devices?.[os], observations.devices?.[os]),
      operations: [...capabilities, 'wait' as const].map(operation => ({
        operation, configuration: input ? 'candidate' : 'blocked',
        live: observations.live?.[os]?.[operation] ?? 'unknown',
      })),
    };
  }
  const androidEnv = [tool('java', (tools?.java ?? javaVersion())?.split('.')[0], '21')];
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(homedir(), 'Library/Android/sdk');
  checked(androidEnv, 'sdk', 'Missing SDK 37 or NDK.', 'Check the Android SDK and NDK.', () => {
    checkSdk(sdk);
    nativeTools(sdk);
  });
  const iosEnv = [tool('xcode', tools?.xcode)];
  const apple: Report['ios'] = platform('ios', ios, iosEnv);
  if (apple.input && 'manager' in apple.input && apple.input.manager === 'swiftpm') {
    if (apple.input.resolution !== 'resolved') iosEnv.push({ name: 'swiftpm', state: 'limited',
      reason: 'Swift package linkage is incomplete.', hint: 'Finish Expo Swift package setup before applying.' });
  } else iosEnv.push(tool('cocoaPods', tools?.cocoaPods));
  if (apple.input?.pods && apple.input.pods !== 'installed') {
    iosEnv.push({ name: 'pods-install', state: 'limited', reason: apple.input.pods === 'pending' ?
      'Pods are not installed yet.' : 'Manifest.lock differs from Podfile.lock.', hint: js?.expo ? 'Check CocoaPods installation in the copy.' : 'Check pod install --deployment in the copy.' });
  }
  return { version: 1, checks, environment, ...(js && { js }), android: platform('android', android, androidEnv), ios: apple };
}
