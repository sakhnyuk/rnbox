import type { DiagnosticResult } from './diagnostics/history.js';
export type { DiagnosticResult } from './diagnostics/history.js';
export type { DiagnosticEvent } from './diagnostics/events.js';
export type { EnvironmentIssue } from './build/diagnostics.js';
export { DiagnosticError } from './build/diagnostics.js';
import { resolve } from 'node:path';
import { fork } from 'node:child_process';
import { exchange, type LeaseCallback } from './exchange.js';
import { delivery } from './local-channel.js';
import { failureSchema, type ElementRef } from './protocol.js';
import { VisualError, type DiffOptions, type Visual } from './visual-api.js';
import { commandSchema, isDiagnostic, type DiagnosticCommand, type Target, type Command, type Result, type Started } from './commands.js';
import { resourceMap, unmetResources } from './resource-protocol.js';
import { socketPath } from './socket.js';
import type { Platform } from './protocol.js';
import type { Managed } from './build/platform.js';
import type { HostRequest } from './build/types.js';
export type { HostMode, HostRequest, HostSelection, HostAnalysis, HostSupport } from './build/types.js';
export type ProjectOptions = { project?: string; platform: Platform; device?: string; host?: HostRequest };

export { VisualError };
export type { CaptureMetadata, DiffOptions, DiffResult } from './visual-api.js';
export type { Address, Target, Status } from './commands.js';
export type { Lease } from './exchange.js';
export type { ResourceName, ResourceState, ResourceMap, UnmetResources } from './resource-protocol.js';
export type { ElementRef } from './protocol.js';

export type ScreenshotOptions = {
  out: string; timeoutMs?: number | undefined; signal?: AbortSignal;
  testID?: string | undefined; ref?: ElementRef | undefined;
};

export type DiagnosticOptions = { timeoutMs?: number | undefined; signal?: AbortSignal | undefined };
export type LogOptions = DiagnosticOptions & { since?: number | undefined; historyId?: string | undefined };
type DiagnosticFailure = Extract<DiagnosticResult, { ok: false }>;
type LogPage = Extract<DiagnosticResult, { events: unknown }>;
type HealthReport = Exclude<DiagnosticResult, DiagnosticFailure | LogPage>;
let saving = 0;
async function loadVisual(): Promise<Visual> {
  const module = './visual/index.js';
  return import(module);
}

export class Client {
  constructor(private readonly home?: string, private readonly visual = loadVisual) {}

  async doctor(options: Partial<ProjectOptions> = {}) {
    if (!options.platform && options.host !== undefined) throw new Error('Specify a platform to select a host');
    if (!options.platform) return (await import('./doctor.js')).doctor(options);
    const adapter = await (await import('./build/platform.js')).platformAdapter(options.platform);
    return (await import('./build/service.js')).platformDoctor(options.project ?? '.', adapter, options.device, options.host);
  }

  async buildProject(options: ProjectOptions) {
    const adapter = await (await import('./build/platform.js')).platformAdapter(options.platform);
    const result = await (await import('./build/service.js')).buildProject(
      options.project ?? '.', adapter, false, options.device, this, this.home, options.host);
    if (result.op !== 'build') throw new Error('Host has not been built');
    return result;
  }

  async startProject(options: ProjectOptions) {
    const adapter = await (await import('./build/platform.js')).platformAdapter(options.platform);
    const result = await (await import('./build/service.js')).buildProject(
      options.project ?? '.', adapter, true, options.device, this, this.home, options.host);
    if (result.op !== 'start') throw new Error('Host is not running');
    return result;
  }

  async start(managed?: Managed): Promise<Started> {
    return (await this.startOwned(managed)).started;
  }

  // Keep the exact child handle for rollback. The socket may already belong to a successor.
  async startOwned(managed?: Managed): Promise<{ started: Started; terminate: () => Promise<void> }> {
    const args = [socketPath(this.home)];
    if (managed) args.push(JSON.stringify(managed));
    const child = fork(new URL('./daemon.js', import.meta.url), args, {
      detached: true, stdio: 'ignore', execArgv: [],
      ...(this.home && { env: { ...process.env, RNBOX_HOME: resolve(this.home) } }),
    });
    const exited = new Promise<void>(done => child.once('exit', () => done()));
    async function terminate() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.ref();
      child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), 5000);
      try { await exited; } finally { clearTimeout(force); }
    }
    return new Promise((accept, reject) => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        void terminate().then(() => reject(new Error('Server startup unconfirmed')));
      }, 10_000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); if (!timedOut) reject(new Error('Server exited — ' + code)); });
      child.once('message', (message: Started | { ok: false; reason: string }) => {
        clearTimeout(timer);
        if (timedOut) return;
        child.unref();
        if (message.ok) accept({ started: message, terminate });
        else reject(new Error(message.reason));
      });
    });
  }

  async request(input: Command, signal?: AbortSignal): Promise<Result> {
    const command = commandSchema.parse(input);
    if (command.op === 'screenshot' || command.op === 'withDevice') {
      throw new Error('Use Client.screenshot or Client.withDevice');
    }
    if (command.op === 'create') command.project = resolve(command.project);
    try {
      const path = socketPath(this.home);
      if ((command.op === 'create' || command.op === 'reset') && command.requireIsolated) {
        // Check the daemon's vocabulary only. Never authorize from this snapshot:
        // the connection may change, so the command always carries the full policy.
        const start = performance.now();
        const timer = command.timeoutMs ? AbortSignal.timeout(command.timeoutMs) : undefined;
        const checkSignal = timer ? (signal ? AbortSignal.any([signal, timer]) : timer) : signal;
        const expired = { ok: false, code: 'TIMEOUT', reason: 'Isolation check timed out. The command was not sent.' } as const;
        let status: Result;
        try {
          status = await exchange(path, { op: 'list' }, checkSignal) as Result;
        } catch (error) {
          if (timer && timer.aborted && !signal?.aborted) return expired;
          throw error;
        }
        if (!status.ok) return status;
        if (command.timeoutMs) {
          command.timeoutMs -= Math.floor(performance.now() - start);
          if (command.timeoutMs <= 0) return expired;
        }
        const host = status.op === 'list' ? status.host : null;
        if (!host?.resources) {
          const resources = unmetResources(resourceMap(host?.sharedResources ?? []), command.requireIsolated)!;
          const reason = host ? 'Update the RNBox server to check isolation' : 'No host available to check isolation';
          return { ok: false, op: command.op, error: { code: 'UNSUPPORTED', outcome: 'rejected', reason, resources } };
        }
      }
      return await exchange(path, command, signal) as Result;
    } catch (error) {
      if (signal?.aborted || !isDiagnostic(command)) throw error;
      return { ok: false, code: 'DAEMON_UNAVAILABLE', reason: 'No response from the local server. Check RNBOX_HOME and session list.' };
    }
  }

  private readDiagnostic<T extends DiagnosticResult>(command: DiagnosticCommand, signal?: AbortSignal) {
    return this.request(command, signal) as Promise<T | DiagnosticFailure>;
  }

  errors(target: Target, { signal, ...options }: LogOptions = {}) {
    return this.readDiagnostic<LogPage>({ ...options, op: 'errors', target }, signal);
  }

  logs(target: Target, { signal, ...options }: LogOptions = {}) {
    return this.readDiagnostic<LogPage>({ ...options, op: 'logs', target }, signal);
  }

  async *followLogs(target: Target, { signal, ...options }: LogOptions = {}) {
    let cursor: DiagnosticCommand = { ...options, target, op: 'logs' };
    while (true) {
      const page: LogPage | DiagnosticFailure = await this.readDiagnostic<LogPage>(cursor, signal);
      if (!page.ok) {
        yield page;
        return;
      }
      const { address, runtimeId, historyId, nextCursor, hasMore, ended }: LogPage = page;
      cursor = { op: 'logs', target: address, runtimeId, historyId, since: nextCursor,
        follow: true, timeoutMs: options.timeoutMs };
      if (page.events.length || page.shared.length || page.lost || ended) yield page;
      if (ended && !hasMore) return;
    }
  }

  health(target: Target, { signal, ...options }: DiagnosticOptions = {}) {
    return this.readDiagnostic<HealthReport>({ ...options, op: 'health', target }, signal);
  }

  diagnose(target: Target, { signal, ...options }: DiagnosticOptions = {}) {
    return this.readDiagnostic<Extract<HealthReport, { recent: unknown }>>({ ...options, op: 'diagnose', target }, signal);
  }

  wait(target: Target, { signal, ...options }: DiagnosticOptions & { healthy: true }) {
    return this.readDiagnostic<HealthReport>({ ...options, op: 'wait', target }, signal);
  }

  async screenshot(target: Target, { out, signal, ...options }: ScreenshotOptions) {
    if (!out?.trim()) throw new VisualError('INVALID_OPTIONS', 'Specify a PNG path');
    const input = commandSchema.safeParse({ ...options, op: 'screenshot', target });
    if (!input.success) throw new VisualError('INVALID_OPTIONS', 'Invalid screenshot options');
    const response = await exchange(socketPath(this.home), input.data, signal);
    const failed = failureSchema.safeParse(response);
    if (failed.success) return failed.data;
    if (response && typeof response === 'object' && 'reason' in response && typeof response.reason === 'string') {
      return { ok: false as const, reason: response.reason };
    }
    const parsed = delivery.safeParse(response);
    if (!parsed.success) throw new VisualError('INVALID_METADATA', 'Invalid screenshot data');
    const { metadata, png } = parsed.data;
    const { image } = metadata;
    const ref = options.ref;
    const expected = ref ?? (typeof target === 'string' ? undefined : target);
    if ((expected && (metadata.hostRunId !== expected.hostRunId || metadata.sessionId !== expected.sessionId ||
        metadata.generation !== expected.generation)) ||
        (ref && (image.elementId !== ref.elementId || image.revision !== ref.revision)) ||
        (!!image.elementId !== !!(ref || options.testID))) {
      throw new VisualError('INVALID_METADATA', 'Screenshot does not match the request');
    }
    if (saving >= 2) throw new VisualError('ARTIFACT_IO', 'Wait for previous screenshots to finish saving');
    saving++;
    try {
      const visual = await this.visual();
      signal?.throwIfAborted();
      const saved = await visual.saveScreenshot({ png: Buffer.from(png, 'base64'), metadata, out: resolve(out) });
      return { ok: true as const, op: 'screenshot' as const, ...saved, metadata };
    } finally {
      saving--;
    }
  }

  async diff(options: DiffOptions) {
    return (await this.visual()).diff(options);
  }

  async panel() {
    return (await this.visual()).panel(this);
  }

  async withDevice<T>(target: Target, fn: LeaseCallback<T>, options: {signal?: AbortSignal; timeoutMs?: number} = {}): Promise<T> {
    const command = commandSchema.parse({ op: 'withDevice', target, timeoutMs: options.timeoutMs });
    let outcome: { value: T } | { error: unknown } | undefined;
    const response = await exchange(socketPath(this.home), command, options.signal, async lease => {
      try {
        if (typeof target !== 'string' && (target.hostRunId !== lease.address.hostRunId ||
            target.sessionId !== lease.address.sessionId || target.generation !== lease.address.generation)) {
          throw new Error('Unexpected lease owner');
        }
        outcome = { value: await fn(lease) };
        lease.signal.throwIfAborted();
      } catch (error) { outcome = { error }; }
    }) as Result;
    if (!response.ok) {
      if ('error' in response) throw Object.assign(new Error(response.error.reason), response.error);
      throw new Error(response.reason);
    }
    if (response.op !== 'withDevice' || !outcome) throw new Error('Device lease was not confirmed');
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  }
}
