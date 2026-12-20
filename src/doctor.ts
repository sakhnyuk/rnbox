import { failedCheck, issueFor, problem } from './build/diagnostics.js';
import type { Check, HostSelection } from './build/types.js';
import type { Platform } from './protocol.js';
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { installedVersion, profile, readManifest } from './project.js';
import { checkProjectOptions } from './build/project.js';
import { cryptoVersion, checkExpo, expoMetro, expoPins, expoProject } from './build/expo/profile.js';
import { listDevices, selectDevice } from './adb.js';

function version(command: string, flag: string) {
  try {
    const text = execFileSync(command, [flag], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000,
    });
    const line = text.trim().split('\n')[0];
    if (line) return line;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new Error(command + ' не найден');
    }
  }
  throw new Error(`Не удалось получить версию через ${command} ${flag}`);
}

export function checkSdk(root: string) {
  for (const file of ['platforms/android-37.0/android.jar', 'build-tools/37.0.0/aapt2']) {
    const path = join(root, file);
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error('Не найден ' + path);
  }
  return root;
}

const system = {
  node: () => process.versions.node,
  npm: () => version('npm', '--version'),
  java: () => version(process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin/java') : 'java', '--version'),
  sdk: () => {
    const root = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(homedir(), 'Library/Android/sdk');
    return checkSdk(root);
  },
  adb: () => version('adb', 'version'),
  devices: listDevices,
};

export interface Report {
  host?: HostSelection;
  adapterVersion?: string;
  platform: Platform;
  ok: boolean;
  project: string;
  checks: Check[];
}

export async function doctor(
  options: { project?: string; device?: string } = {},
  probes = system,
): Promise<Report> {
  const project = resolve(options.project ?? '.');
  const manifest = join(project, 'package.json');
  const checks: Check[] = [];
  async function check(name: string, probe: () => string | Promise<string>, expected?: string) {
    try {
      const value = await probe();
      if (expected && value !== expected) throw new Error(`Ожидалась версия ${expected}, найдена ${value}`);
      checks.push({ name, ok: true, value });
      return true;
    } catch (error) {
      const issue = expected ? issueFor('android', 'environment', 'VERSION_MISMATCH',
        'Не подтверждена версия ' + name, 'Установите ' + name + ' ' + expected + '.') :
        problem(error, 'android', name === 'project' ? 'project' : name === 'device' ? 'device' : 'environment').issue;
      checks.push(failedCheck(name, issue));
      return false;
    }
  }

  let expo = false, crypto = false;
  if (await check('project', () => {
    const pkg = readManifest(manifest);
    if (!expoProject(pkg)) return manifest;
    checkProjectOptions(project, 'android', pkg);
    checkExpo(project, 'android');
    expo = true;
    crypto = Object.hasOwn(pkg.dependencies ?? {}, 'expo-crypto');
    return 'Expo SDK 58 (экспериментальный)';
  })) {
    if (expo) {
      const versions = { ...expoPins, metro: expoMetro, ...(crypto ? { 'expo-crypto': cryptoVersion } : {}) };
      for (const [name, value] of Object.entries(versions)) checks.push({ name, ok: true, value });
    } else for (const name of ['react-native', 'react', 'metro'] as const) {
      await check(name, () => installedVersion(manifest, name), profile[name]);
    }
  }
  await check('node', probes.node, profile.node);
  await check('npm', probes.npm, profile.npm);
  const adapter = probes === system ? (await import('./build/android.js')).androidAdapter : undefined;
  if (adapter?.preflight) {
    const { probeContext, safeChecks } = await import('./build/service.js');
    try {
      checks.push(...safeChecks(await adapter.preflight(probeContext(), options.device), 'android'));
    } catch (error) {
      checks.push(failedCheck('environment', problem(error, 'android', 'environment').issue));
    }
  } else {
    await check('java', probes.java);
    await check('android-37.0', probes.sdk);
    if (await check('adb', probes.adb)) {
      await check('device', async () => selectDevice(await probes.devices(), options.device));
    }
  }
  return { platform: 'android', ok: checks.every(check => check.ok), project, checks };
}
