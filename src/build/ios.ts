import { randomUUID } from 'node:crypto';
import { lstat, open, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hostAppId } from './hosts.js';
import { z } from 'zod';
import { deviceError, selectDevice } from '../diagnostics-ios/simulators.js';
import { DiagnosticError, issueFor, type EnvironmentIssue } from './diagnostics.js';
import type { Check, Context, InstallContext, PlatformAdapter, ProbeContext } from './types.js';
import { build } from './ios/build.js';
import { podFingerprint } from './ios/pods.js';
import { analyze, checkProject, expoIOS } from './ios/project.js';

type Probe = () => Promise<string>;

function probes(ctx: ProbeContext, injectedTemplate?: string) {
  function tool(file: string, args: string[], pattern: RegExp, failure: EnvironmentIssue, label?: string): Probe {
    return async () => {
      ctx.signal?.throwIfAborted();
      try {
        const { stdout } = await ctx.run(file, args, { sensitive: true, timeoutMs: 10_000 });
        const value = stdout.trim();
        if (value.length <= 96 && pattern.test(value)) return label ?? value.replace(/\s+/g, ' ');
      } catch {
        ctx.signal?.throwIfAborted();
      }
      throw new DiagnosticError(failure);
    };
  }
  const sdk = issueFor('ios', 'environment', 'SDK_MISSING', 'Не удалось проверить SDK iOS Simulator.',
    'Проверьте выбранный Xcode и установку iOS SDK.');
  return {
    ...(injectedTemplate && { xcodeproj: tool('ruby', [join(injectedTemplate, 'ios/Injected/prepare.rb'), '--version'],
      /^\d+\.\d+\.\d+$/, issueFor('ios', 'environment', 'TOOL_FAILED', 'Не удалось проверить xcodeproj.',
        'Установите Ruby и xcodeproj из зависимостей CocoaPods.')) }),
    arch: tool('uname', ['-sm'], /^Darwin arm64$/, issueFor('ios', 'environment', 'ARCH_UNSUPPORTED',
      'Требуется macOS arm64.', 'Запустите RNBox на Mac с Apple Silicon без Rosetta.'), 'arm64'),
    xcode: tool('xcodebuild', ['-version'], /^Xcode [\d.]+\s+Build version \d+[A-Za-z]\d+[A-Za-z]?$/,
      issueFor('ios', 'environment', 'XCODE_MISSING', 'Не удалось проверить версию Xcode.',
        'Установите Xcode и проверьте xcode-select -p и xcodebuild -version.')),
    sdk: tool('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-version'], /^\d+(\.\d+)*$/, sdk),
    sdkBuild: tool('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-build-version'], /^\d+[A-Za-z]\d+[A-Za-z]?$/, sdk),
    cocoaPods: tool('pod', ['--version'], /^\d+\.\d+\.\d+$/, issueFor('ios', 'environment', 'PODS_MISSING',
      'Не удалось проверить версию CocoaPods.', 'Установите CocoaPods и проверьте pod --version в PATH процесса RNBox.')),
  };
}

async function check(ctx: ProbeContext, name: string, probe: Probe): Promise<Check> {
  try {
    return { name, ok: true, value: await probe() };
  } catch (error) {
    ctx.signal?.throwIfAborted();
    const issue = error instanceof DiagnosticError ? error.issue :
      issueFor('ios', 'environment', 'TOOL_FAILED', 'Ошибка проверки iOS.', 'Проверьте установку инструментов Xcode.');
    return { name, ok: false, reason: issue.reason, issue };
  }
}

function probeDevice(ctx: ProbeContext, device?: string) {
  return check(ctx, 'device', () => selectDevice(ctx, device));
}

function preflight(ctx: ProbeContext, device?: string, injectedTemplate?: string) {
  const tools = Object.entries(probes(ctx, injectedTemplate)).map(([name, probe]) => check(ctx, name, probe));
  return Promise.all([...tools, probeDevice(ctx, device)]);
}

async function doctor(ctx: Context, device?: string) {
  const [checks, configuration] = await Promise.all([
    preflight(ctx, device, ctx.host === 'injected' ? ctx.templateDir : undefined), check(ctx, 'configuration', () => checkProject(ctx)),
  ]);
  return [...checks, configuration];
}

async function fingerprint(ctx: Context) {
  const checks = { ...probes(ctx, ctx.host === 'injected' ? ctx.templateDir : undefined), configuration: () => checkProject(ctx) };
  const entries = Object.entries(checks).map(async ([name, probe]) => [name, await probe()] as const);
  return { ...Object.fromEntries(await Promise.all(entries)), pods: podFingerprint(ctx.project),
    ...(ctx.project.expo && { expo: JSON.stringify(expoIOS) }) };
}

async function installAndConnect({ run, device, artifact, connectUrl, signal, host = 'managed' }: InstallContext) {
  signal?.throwIfAborted();
  if (!z.uuid().safeParse(device).success) throw deviceError('DEVICE_INVALID');
  try {
    await run('xcrun', ['simctl', 'install', device, artifact], { timeoutMs: 120_000, sensitive: true });
  } catch {
    signal?.throwIfAborted();
    throw new DiagnosticError(issueFor('ios', 'install', 'INSTALL_FAILED', 'Не удалось установить хост RNBox.',
      'Проверьте свободное место и состояние выбранного симулятора через doctor.'));
  }
  signal?.throwIfAborted();
  try {
    const id = hostAppId[host];
    const { stdout } = await run('xcrun', ['simctl', 'get_app_container', device, id, 'data'], { sensitive: true });
    const container = stdout.trim();
    const tmp = join(container, 'tmp');
    if (!isAbsolute(container) || !(await lstat(container)).isDirectory() || !(await lstat(tmp)).isDirectory()) {
      throw new Error('Invalid data container');
    }
    // Only a random file name goes through simctl. A normal launch cannot
    // consume an abandoned request, even after a crash of the CLI.
    const name = 'rnbox-' + randomUUID() + '.once';
    const path = join(tmp, name);
    const file = await open(path, 'wx', 0o600);
    try {
      try { await file.writeFile(connectUrl); } finally { await file.close(); }
      await run('xcrun', ['simctl', 'launch', '--terminate-running-process', device, id, name], { sensitive: true });
      // simctl returns before UIKit calls the scene delegate.
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        signal?.throwIfAborted();
        try { await lstat(path); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
          throw error;
        }
        await delay(50, undefined, { signal });
      }
      throw new Error('Request was not consumed');
    } finally {
      await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  } catch {
    signal?.throwIfAborted();
    throw new DiagnosticError(issueFor('ios', 'launch', 'LAUNCH_FAILED', 'simctl не подтвердил запуск хоста RNBox.',
      'Проверьте состояние симулятора и установленного хоста перед повторным запуском.'));
  }
}

export const iosAdapter: PlatformAdapter = {
  platform: 'ios', adapterVersion: 'ios-1', analyze, preflight, probeDevice, doctor, selectDevice, fingerprint, build, installAndConnect,
};
