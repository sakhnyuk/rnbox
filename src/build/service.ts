import { DiagnosticError, failedCheck, issueFor, problem, type EnvironmentIssue } from './diagnostics.js';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '../client.js';
import type { Report } from '../doctor.js';
import { profile } from '../project.js';
import { cached, cacheRoot, type BuildReport } from './cache.js';
import { context, fingerprint, fingerprintContext, stage } from './inputs.js';
import { hostAppId } from './hosts.js';
import { nativeSummary } from './native.js';
import { expoIOS } from './ios/project.js';
import { runner } from './run.js';
import type { Check, Context, HostRequest, HostSelection, PlatformAdapter, ProbeContext } from './types.js';

export function probeContext(signal?: AbortSignal): ProbeContext {
  const env = { ...process.env, NODE_BINARY: process.execPath };
  return { env, run: runner(env, signal), ...(signal && { signal }) };
}

export function safeChecks(checks: Check[], platform: PlatformAdapter['platform']) {
  return checks.map(check => {
    if (check.ok) return check;
    const issue = check.issue ?? problem(undefined, platform, check.name === 'device' ? 'device' : 'environment').issue;
    return failedCheck(check.name, issue);
  });
}

function nativeReport({ project }: Context) {
  const native = nativeSummary(project.native);
  if (!project.expo) return { native };
  const { packages, excluded, config } = project.expo;
  for (const [name, version] of Object.entries(packages)) {
    const requires = name === 'expo-modules-core' || name === 'expo-modules-jsi' ? [] : ['expo-modules-core'];
    if (project.platform === 'ios') {
      if (name === 'expo' || name === 'expo-modules-core') requires.push('expo-modules-jsi');
      if (name === 'expo-router') requires.push('react-native-screens');
    }
    native[name] = { version, codegen: null, requires };
  }
  return {
    native,
    modules: { ...project.modules, ...packages },
    expo: { sdk: 58, experimental: true, launcher: 'rnbox', excluded, plugins: config.plugins,
      ...(project.platform === 'ios' && { ios: expoIOS }),
      omitted: ['dev-client URL scheme', 'dev-launcher network discovery', 'dev-client network inspector'] },
  };
}

export async function platformDoctor(path: string, adapter: PlatformAdapter, requested?: string,
  request: HostRequest = 'auto'): Promise<Report> {
  let host: HostSelection | undefined;
  const checks: Check[] = [];
  const project = resolve(path);
  async function version(name: 'node' | 'npm', probe: () => Promise<string>) {
    try {
      const value = await probe();
      if (value !== profile[name]) throw new Error('Expected ' + profile[name] + ', found ' + value);
      checks.push({ name, ok: true, value });
    } catch {
      checks.push(failedCheck(name, issueFor(adapter.platform, 'environment', 'VERSION_MISMATCH',
        'Could not verify the version of ' + name, 'Install ' + name + ' ' + profile[name] + '.')));
    }
  }
  await version('node', async () => process.versions.node);
  await version('npm', async () => (await runner(process.env)('npm', ['--version'])).stdout.trim());
  let ctx: Context | undefined;
  try {
    ({ ctx, host } = await context(project, adapter, undefined, request));
    const report = nativeReport(ctx);
    if (report.expo) checks.push({ name: 'expo', ok: true, value: JSON.stringify(report.expo) });
    checks.push({ name: 'project', ok: true, value: ctx.project.root },
      { name: 'react-native', ok: true, value: profile['react-native'] },
      { name: 'modules', ok: true, value: JSON.stringify(report.modules ?? ctx.project.modules) });
  } catch (error) {
    const failure = problem(error, adapter.platform, 'project');
    host = failure.host;
    checks.push(failedCheck('project', failure.issue));
  }
  try {
    const environment = ctx ? await adapter.doctor(ctx, requested) :
      await adapter.preflight?.(probeContext(), requested) ?? [];
    checks.push(...safeChecks(environment, adapter.platform));
  } catch (error) {
    checks.push(failedCheck('environment', problem(error, adapter.platform, 'environment').issue));
  }
  return { project, platform: adapter.platform, checks, ...(host && { host }),
    adapterVersion: adapter.adapterVersion ?? '1', ok: checks.every(c => c.ok) };
}

export async function connect(client: Client, adapter: PlatformAdapter, ctx: Context,
  root: string, device: string, report: BuildReport) {
  const platform = adapter.platform;
  const hostMode = ctx.host ?? 'managed';
  if (report.platform !== platform || report.appId !== hostAppId[hostMode]) {
    throw new DiagnosticError(issueFor(platform, 'install', 'INSTALL_FAILED',
      'Artifact does not match the selected platform or host', 'Check the cache and rebuild.'));
  }
  const { started, terminate } = await client.startOwned({ root, device, platform, key: report.key, hostMode })
    .catch(error => { throw problem(error, platform, 'connection'); });
  let phase: EnvironmentIssue['stage'] = 'install';
  try {
    ctx.signal?.throwIfAborted();
    await adapter.installAndConnect({ ...ctx, device, artifact: report.artifact, connectUrl: started.connectUrl });
    phase = 'handshake';
    const end = performance.now() + 30_000;
    do {
      ctx.signal?.throwIfAborted();
      const status = await client.request({ op: 'list' });
      if (!status.ok || status.op !== 'list' || status.pid !== started.pid) throw new Error('The server changed');
      if (status.hostMode === hostMode && status.host?.platform === platform && status.host.buildKey === report.key) {
        return { ok: true as const, op: 'start' as const, ...report, ...nativeReport(ctx),
          pid: started.pid, device, hostRunId: status.host.hostRunId };
      }
      await delay(100, undefined, { signal: ctx.signal });
    } while (performance.now() < end);
    throw new Error('The host did not confirm the platform and buildKey within 30 seconds');
  } catch (error) {
    await terminate();
    throw problem(error, platform, phase);
  }
}

export async function buildProject(path: string, adapter: PlatformAdapter, start: boolean, requested?: string,
  client = new Client(), home?: string, request: HostRequest = 'auto') {
  let host: HostSelection | undefined;
  const cancel = new AbortController();
  const abort = () => cancel.abort();
  const signal = cancel.signal;
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  let phase: EnvironmentIssue['stage'] = 'environment';
  try {
    let device: string | undefined;
    if (start && adapter.preflight) {
      const checks = safeChecks(await adapter.preflight(probeContext(signal), requested), adapter.platform);
      for (const check of checks) {
        if (!check.ok) throw new DiagnosticError(check.issue);
        if (check.name === 'device') device = check.value;
      }
      if (!device) throw problem(undefined, adapter.platform, 'device');
    }
    phase = 'project';
    const inspected = await context(path, adapter, signal, request);
    host = inspected.host;
    phase = 'device';
    if (!device && (start || requested)) device = await adapter.selectDevice(inspected.ctx, requested);
    phase = 'fingerprint';
    const { ctx, inputs, key } = await fingerprintContext(inspected, adapter);
    phase = 'build';
    const root = cacheRoot(home, ctx.project);
    return await cached(root, inputs, async (workDir, outDir) => {
      const build = { ...ctx, key, workDir, outDir, hostDir: join(workDir, 'host') };
      await stage(build, inputs);
      const result = await adapter.build(build);
      if ((await fingerprint(ctx.project.root, adapter, signal, request)).key !== key) {
        throw new Error('Inputs changed during the build. Run build again');
      }
      return result;
    }, async report => {
      const result = start ? await connect(client, adapter, ctx, root, device!, report)
        : { ok: true as const, op: 'build' as const, ...report, ...nativeReport(ctx) };
      return { ...result, host: inspected.host, adapterVersion: inputs.adapterVersion! };
    }, signal);
  } catch (error) {
    if (signal.aborted) throw new DiagnosticError(issueFor(adapter.platform, phase, 'CANCELLED',
      'Operation canceled', 'Check the current state before retrying.'), host);
    const failure = problem(error, adapter.platform, phase);
    throw host ? new DiagnosticError(failure.issue, host) : failure;
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}
