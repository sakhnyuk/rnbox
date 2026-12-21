import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { AdbError, emulatorAbi, emulatorSerial, listDevices, type Device } from '../adb.js';
import { DiagnosticError, issueFor, type EnvironmentCode, type EnvironmentIssue } from '../build/diagnostics.js';
import type { Check, ProbeContext } from '../build/types.js';

export const ndk = '27.1.12297006';
export const abi = 'arm64-v8a';
const probe = { sensitive: true, timeoutMs: 3000 };

export function environment({ env }: ProbeContext) {
  const JAVA_HOME = env.JAVA_HOME || '/opt/homebrew/opt/openjdk@21';
  const ANDROID_HOME = env.ANDROID_HOME || env.ANDROID_SDK_ROOT || join(homedir(), 'Library/Android/sdk');
  return {
    JAVA_HOME, ANDROID_HOME, ANDROID_SDK_ROOT: ANDROID_HOME,
    PATH: [dirname(process.execPath), join(JAVA_HOME, 'bin'), env.PATH].join(':'),
  };
}

export function failure(stage: EnvironmentIssue['stage'], code: EnvironmentCode,
  reason: string, hint: string, retryable = false) {
  return new DiagnosticError(issueFor('android', stage, code, reason, hint, retryable));
}

export async function check(name: string, read: () => string | Promise<string>): Promise<Check> {
  try { return { name, ok: true, value: await read() }; }
  catch (error) {
    if (!(error instanceof DiagnosticError)) throw error;
    return { name, ok: false, reason: error.issue.reason, issue: error.issue };
  }
}

function installed(path: string) {
  try { return statSync(path).isFile(); } catch { return false; }
}

export function sdk(root: string) {
  if (!installed(join(root, 'platforms/android-37.0/android.jar')) ||
      !installed(join(root, 'build-tools/37.0.0/aapt2'))) {
    throw failure('environment', 'SDK_MISSING', 'Missing Android SDK Platform 37 or Build Tools 37.0.0',
      'Check ANDROID_HOME and install Platform 37 and Build Tools 37.0.0 through SDK Manager');
  }
  return 'Android SDK 37, Build Tools 37.0.0';
}

export function nativeTools(root: string) {
  if (!installed(join(root, 'ndk', ndk, 'ndk-build'))) {
    throw failure('environment', 'NDK_MISSING', 'Missing Android NDK ' + ndk, 'Install NDK ' + ndk + ' through SDK Manager');
  }
  return ndk;
}

export async function java(ctx: ProbeContext) {
  const { JAVA_HOME } = environment(ctx);
  let version: string;
  try { version = (await ctx.run(join(JAVA_HOME, 'bin/java'), ['--version'], probe)).stdout.trim(); }
  catch {
    ctx.signal?.throwIfAborted();
    throw failure('environment', 'JDK_MISSING', 'Could not start Java', 'Set JAVA_HOME to the path of JDK 21');
  }
  if (!/^(openjdk|java) 21\b/.test(version)) {
    throw failure('environment', 'JDK_VERSION', 'Java version incompatible with the Android profile', 'Set JAVA_HOME to JDK 21');
  }
  return version; // Used only in the build fingerprint. Do not print tool output.
}

async function adb(ctx: ProbeContext) {
  try {
    const { stdout } = await ctx.run('adb', ['version'], probe);
    const version = /^(?:Android Debug Bridge version|adb) (\d+\.\d+\.\d+)\b/.exec(stdout);
    if (version) return 'adb ' + version[1];
  } catch { ctx.signal?.throwIfAborted(); }
  throw failure('environment', 'ADB_MISSING', 'Could not verify the adb client', 'Install SDK Platform Tools and add adb to PATH');
}

async function avds(ctx: ProbeContext) {
  const emulator = join(environment(ctx).ANDROID_HOME, 'emulator/emulator');
  if (!installed(emulator)) throw failure('environment', 'EMULATOR_MISSING', 'Android Emulator not found',
    'Install Android Emulator in SDK Manager and check ANDROID_HOME');
  let stdout: string;
  try { ({ stdout } = await ctx.run(emulator, ['-list-avds'], probe)); }
  catch {
    ctx.signal?.throwIfAborted();
    throw failure('environment', 'AVD_LIST_FAILED', 'Could not list AVDs', 'Check emulator -list-avds and ANDROID_AVD_HOME', true);
  }
  if (!stdout.trim()) throw failure('device', 'NO_AVD', 'No AVDs configured', 'Create an Android Virtual Device with an arm64-v8a image');
  return 'AVD configured';
}

async function devices(ctx: ProbeContext) {
  try { return (await listDevices(undefined, ctx)).filter(d => emulatorSerial.test(d.serial)); }
  catch (error) {
    ctx.signal?.throwIfAborted();
    if (error instanceof AdbError && error.kind === 'protocol') {
      throw failure('device', 'ADB_PROTOCOL', 'Invalid adb server response', 'Check the local adb server port and version', true);
    }
    throw failure('device', 'ADB_UNAVAILABLE', 'Local adb server unavailable',
      'Check the local adb port and start the server manually without forwarding', true);
  }
}

function validateSerial(requested?: string) {
  if (requested !== undefined && !emulatorSerial.test(requested)) {
    throw failure('device', 'DEVICE_INVALID', 'Invalid Android Emulator ID', 'Specify --device emulator-<port>', false);
  }
}

function choose(list: Device[], requested?: string) {
  const candidates = list.filter(d => d.state === 'device');
  const ids = candidates.map(d => d.serial).slice(0, 16);
  const reject = (code: EnvironmentCode, reason: string, hint: string, retryable = true): never => {
    throw new DiagnosticError({ ...issueFor('android', 'device', code, reason, hint, retryable), candidates: ids });
  };
  if (requested === undefined && candidates.length > 1) {
    return reject('DEVICE_AMBIGUOUS', 'Multiple emulators available', 'Specify --device <serial> from the list of available devices', false);
  }
  const target = requested !== undefined ? list.find(d => d.serial === requested) : candidates[0] ?? list[0];
  if (!target) return reject('DEVICE_NOT_FOUND', 'The selected emulator is missing from adb', 'Check --device and the emulator state', false);
  if (target.state === 'device') return target.serial;
  if (target.state === 'offline') return reject('DEVICE_OFFLINE', 'Emulator offline', 'Wait for the emulator to connect to adb');
  if (target.state === 'unauthorized') {
    return reject('DEVICE_UNAUTHORIZED', 'No adb debugging permission', 'Allow debugging on the emulator');
  }
  return reject('DEVICE_UNAVAILABLE', 'Emulator unavailable', 'Check the emulator state and adb');
}

// Connection loss does not justify selecting a replacement or opening a shell.
export function probeDevice(ctx: ProbeContext, serial: string) {
  return check('device', async () => {
    validateSerial(serial);
    return choose(await devices(ctx), serial);
  });
}

export async function device(ctx: ProbeContext, requested?: string) {
  validateSerial(requested);
  const list = await devices(ctx);
  if (!list.length && requested === undefined) {
    await avds(ctx);
    throw failure('device', 'DEVICE_STOPPED', 'No emulators connected', 'Start an arm64-v8a AVD and wait for it to connect to adb', false);
  }
  const serial = choose(list, requested);
  let actual: string;
  try { actual = await emulatorAbi(serial, ctx); }
  catch {
    ctx.signal?.throwIfAborted();
    // A target can disappear between enumeration and transport selection.
    choose(await devices(ctx), serial);
    throw failure('device', 'DEVICE_UNAVAILABLE', 'Could not verify the emulator ABI', 'Wait for Android to finish booting', true);
  }
  if (actual !== abi) throw failure('device', 'DEVICE_ABI', 'Incompatible emulator ABI', 'Select an arm64-v8a emulator');
  return serial;
}

export async function preflight(ctx: ProbeContext, requested?: string): Promise<Check[]> {
  const { ANDROID_HOME } = environment(ctx);
  const checks = await Promise.all([
    check('java', async () => { await java(ctx); return 'JDK 21'; }),
    check('android-37.0', () => sdk(ANDROID_HOME)),
    check('ndk', () => nativeTools(ANDROID_HOME)),
    check('adb', () => adb(ctx)),
    check('device', () => device(ctx, requested)),
  ]);
  // Even without a running adb daemon, doctor can independently inspect local AVDs.
  if (checks.some(c => !c.ok && c.issue?.code === 'ADB_UNAVAILABLE')) checks.push(await check('avd', () => avds(ctx)));
  return checks;
}
