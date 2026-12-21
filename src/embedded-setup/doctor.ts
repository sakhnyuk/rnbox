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
import { capabilities, type Check, type Observations, type PlatformReport, type Report } from './contracts.js';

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
  const files = new Files(realpathSync(options.project));
  const checks: Check[] = [];
  const js = javascript(files, checks);
  const { tools } = observations;
  const npm = tools?.npm ?? /^npm\/([\d.]+)\b/.exec(process.env.npm_config_user_agent ?? '')?.[1];
  const environment = [tool('node', process.versions.node, profile.node), tool('npm', npm, profile.npm)];
  function platform<T>(os: Platform, read: (files: Files, checks: Check[], component?: string) => T | undefined,
    environment: Check[]): PlatformReport<T> {
    const checks: Check[] = [];
    const input = read(files, checks, js?.component);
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
  const iosEnv = [tool('xcode', tools?.xcode), tool('cocoaPods', tools?.cocoaPods)];
  const apple = platform('ios', ios, iosEnv);
  if (apple.input && apple.input.pods !== 'installed') {
    iosEnv.push({ name: 'pods-install', state: 'limited', reason: apple.input.pods === 'pending' ?
      'Pods are not installed yet.' : 'Manifest.lock differs from Podfile.lock.', hint: 'Check pod install --deployment in the copy.' });
  }
  return { version: 1, checks, environment, ...(js && { js }), android: platform('android', android, androidEnv), ios: apple };
}
