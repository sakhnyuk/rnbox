import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { metroUrl, type Platform, type Runtime } from './protocol.js';
import { symbolicator } from './diagnostics-js/symbolicate.js';
import { metroMessageSchema, type MetroDiagnosticsLease, type MetroReporter, type MetroSignal } from './diagnostics-protocol.js';

export interface MetroLease extends MetroDiagnosticsLease {
  pid: number;
  readonly alive: boolean;
  ready: Promise<Runtime>;
  release(): Promise<void>;
}

function launch(root: string, expo: boolean, devTools: boolean, workerId: string, report?: MetroReporter) {
  let stopping = false, ended = false;
  function emit(event: MetroSignal) {
    if (stopping || ended) return;
    try { report?.({workerId, event}); } catch { /* Diagnostics cannot block startup or shutdown. */ }
  }
  // Metro's default file map and transformer caches both live in os.tmpdir().
  const cache = mkdtempSync(join(tmpdir(), 'rnbox-metro-'));
  const spawn = () => fork(new URL('./metro-worker.js', import.meta.url), [...(devTools ? ['--devtools'] : []), ...(expo ? ['--expo'] : [])], {
    cwd: root, stdio: 'ignore', execArgv: [], env: { ...process.env, TMPDIR: cache },
  });
  let child;
  try {
    child = spawn();
  } catch {
    rmSync(cache, { recursive: true, force: true });
    emit({source: 'metro', code: 'METRO_START', stage: 'bundle'});
    throw new Error('METRO_START');
  }
  const ready = Promise.withResolvers<number>();
  const stopped = Promise.withResolvers<void>();
  function fail(code: 'METRO_CONFIG' | 'METRO_START' | 'METRO_EXIT') {
    emit({source: 'metro', code, stage: 'bundle'});
    ended = true;
    ready.reject(new Error(code));
  }
  child.on('message', message => {
    if (!message || typeof message !== 'object' || ended || stopping) return;
    if ('diagnostic' in message) {
      const parsed = metroMessageSchema.safeParse(message);
      if (parsed.success) emit(parsed.data.diagnostic);
    } else if ('port' in message && typeof message.port === 'number' &&
        Number.isInteger(message.port) && message.port > 0 && message.port <= 65535) {
      ready.resolve(message.port);
    } else if ('startupError' in message || 'reason' in message || 'port' in message) {
      fail('startupError' in message && message.startupError === 'METRO_CONFIG' ? 'METRO_CONFIG' : 'METRO_START');
    }
  });
  child.once('error', () => fail('METRO_START'));
  child.once('close', () => {
    fail('METRO_EXIT');
    void rm(cache, { recursive: true, force: true, maxRetries: 3 })
      .catch(() => console.error('Could not clear the Metro cache'))
      .finally(stopped.resolve);
  });
  return {
    child, workerId, symbolicate: symbolicator(child), port: ready.promise, users: 0,
    async stop() {
      stopping = true;
      if (child.exitCode !== null || child.signalCode !== null) return stopped.promise;
      child.kill();
      const force = setTimeout(() => child.kill('SIGKILL'), 2000);
      try { await stopped.promise; } finally { clearTimeout(force); }
    },
  };
}

// A pool is scoped to a single hello. Leases count pending creates as well as live sessions.
export class MetroPool {
  constructor(private readonly devTools = false, private readonly report?: MetroReporter) {}

  private readonly processes = new Map<string, ReturnType<typeof launch>>();

  acquire({ root, componentName, platform, expo }: { expo?: object; root: string; componentName: string; platform: Platform },
      bind?: (workerId: string) => void): MetroLease {
    const existing = this.processes.get(root);
    const workerId = existing?.workerId ?? randomUUID();
    // fork can report a startup failure before a lease exists.
    bind?.(workerId);
    const metro = existing ?? launch(root, !!expo, this.devTools, workerId, this.report);
    if (metro.child.exitCode !== null || metro.child.signalCode !== null) {
      throw new Error('Metro stopped. Delete and recreate the sessions for this project');
    }
    this.processes.set(root, metro);
    metro.users++;
    let released = false;
    return {
      pid: metro.child.pid!, workerId: metro.workerId,
      async symbolicate(event) {
        if (released) return [];
        const result = await metro.symbolicate(event);
        return released ? [] : result;
      },
      get alive() { return metro.child.exitCode === null && metro.child.signalCode === null; },
      ready: metro.port.then(port => ({
        componentName,
        bundleUrl: metroUrl(platform, port),
      })),
      release: async () => {
        if (released) return;
        released = true;
        if (--metro.users === 0) {
          this.processes.delete(root);
          await metro.stop();
        }
      },
    };
  }
}
