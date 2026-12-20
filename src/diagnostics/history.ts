import { randomUUID } from 'node:crypto';
import { timeout, type Address, type DiagnosticCommand, type Target } from '../commands.js';
import type { Hello, Request, Response } from '../protocol.js';
import { diagnosticFrameSchema, metroSignalSchema, sourceFramesSchema, type MetroDiagnosticsLease,
  type MetroReporter } from '../diagnostics-protocol.js';
import { commandFailure, describe, deviceFailure, type Detail, type DiagnosticEvent } from './events.js';
import { RuntimeState } from './runtime.js';
import type { ResourceMap } from '../resource-protocol.js';
import type { Check } from '../build/types.js';

const MAX_BYTES = 1024 * 1024;
const LIMIT = 512;
const PAGE = 64;
const same = (a: Address, b: Address) =>
  a.sessionId === b.sessionId && a.hostRunId === b.hostRunId && a.generation === b.generation;

function failure(code: string, reason: string) {
  return { ok: false as const, code, reason };
}

type Lookup = (device: string) => Promise<Check>;
type Scope = { scope: 'host' } | { scope: 'metro'; workerId: string } |
  { scope: 'runtime'; address: Address; requestId: string };
type Row = { event: DiagnosticEvent; size: number };

export class History {
  private readonly id = randomUUID();
  private seq = 0;
  private bytes = 0;
  private readonly rows: Row[] = [];
  private readonly hostIssues = new WeakMap<Hello, Map<string, DiagnosticEvent>>();
  private readonly records = new Map<string, RuntimeState>();
  private readonly archived = new Set<string>();
  private readonly devices = new Map<string, 'available' | 'unavailable' | 'unknown'>();
  private readonly watchers = new Set<() => void>();
  private stopping = false;

  private notify() {
    for (const wake of this.watchers) wake();
  }

  stop() {
    this.stopping = true;
    this.notify();
  }

  private async changed(signal: AbortSignal, ms: number) {
    if (signal.aborted || this.stopping) return;
    return new Promise<void>(resolve => {
      const wake = () => {
        this.watchers.delete(wake);
        signal.removeEventListener('abort', wake);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      signal.addEventListener('abort', wake, { once: true });
      this.watchers.add(wake);
    });
  }

  private trim() {
    while (this.rows.length > LIMIT || this.bytes > MAX_BYTES) this.bytes -= this.rows.shift()!.size;
  }

  private append(hello: Hello, scope: Scope, detail: Detail) {
    const event: DiagnosticEvent = { ...detail, ...scope, hostRunId: hello.hostRunId,
      platform: hello.platform ?? 'android', at: Date.now(), seq: ++this.seq };
    const row = { event, size: Buffer.byteLength(JSON.stringify(event)) };
    this.rows.push(row);
    this.bytes += row.size;
    this.trim();
    this.notify();
    return row;
  }

  private record(state: RuntimeState, detail: Detail) {
    return this.append(state.hello, { scope: 'runtime', address: state.address, requestId: state.requestId }, detail);
  }

  private archive(state: RuntimeState) {
    this.archived.add(state.requestId);
    if (this.archived.size > 128) {
      const oldest = this.archived.values().next().value!;
      this.archived.delete(oldest);
      this.records.delete(oldest);
    }
    this.notify();
  }

  private find(target: Target) {
    let last: RuntimeState | undefined;
    for (const state of this.records.values()) {
      if (typeof target === 'string' ? state.name !== target : !same(state.address, target)) continue;
      if (state.phase === 'live') return state;
      // A rejected replacement never owned the name. Keep the last accepted runtime after disconnect.
      if (typeof target === 'string' && last?.lastConfirmed && last.hello === state.hello &&
          last.address.sessionId === state.address.sessionId && state.phase === 'failed') continue;
      last = state;
    }
    return last;
  }

  begin(hello: Hello, request: Request, resources?: ResourceMap) {
    if (request.op !== 'create' && request.op !== 'reset') return;
    const old = this.find(request);
    const name = request.op === 'create' ? request.name : old?.name;
    if (!name) return;
    const { hostRunId, sessionId, generation, requestId } = request;
    const address = { hostRunId, sessionId, generation: request.op === 'reset' ? generation + 1 : generation };
    const state = new RuntimeState(address, requestId, name, hello, resources);
    const hostIssues = this.hostIssues.get(hello) ?? new Map<string, DiagnosticEvent>();
    this.hostIssues.set(hello, hostIssues);
    state.hostIssues = hostIssues;
    this.records.set(requestId, state);
  }

  bind(requestId: string, lease: Partial<MetroDiagnosticsLease>) {
    const state = this.records.get(requestId);
    if (!state || !lease.workerId || state.workerId === lease.workerId) return;
    state.workerId = lease.workerId;
    for (const other of this.records.values()) {
      if (other !== state && other.hello === state.hello && !other.ended && other.workerId === lease.workerId) {
        state.metroIssues = other.metroIssues;
        break;
      }
    }
  }

  sent(request: Request, lease?: Partial<MetroDiagnosticsLease>) {
    const state = this.records.get(request.requestId);
    if (!state) return;
    state.phase = 'sent';
    if (lease) this.bind(request.requestId, lease);
  }

  finish(request: Request, reply: Response) {
    const candidate = this.records.get(request.requestId);
    const previous = this.find(request);
    const state = candidate ?? previous;
    if (!state || state.ended) return;
    if (!reply.ok) {
      const stage = state.phase === 'preparing' ? 'prepare' : reply.error.outcome === 'unknown' ? 'sent' : 'response';
      state.lastFailure = this.record(state, commandFailure(reply, stage)).event;
      if (candidate) {
        state.phase = reply.error.outcome === 'unknown' ? 'unknown' : 'failed';
        this.archive(state);
      }
      if (previous && previous !== candidate && reply.error.outcome === 'unknown' &&
          (request.op === 'reset' || request.op === 'destroy')) {
        previous.phase = 'unknown';
        this.archive(previous);
      }
      return;
    }
    if (previous && (reply.op === 'reset' || reply.op === 'destroy')) {
      previous.phase = 'retired';
      this.archive(previous);
    }
    if (candidate) candidate.phase = 'live';
    state.observe(reply);
    this.notify();
  }

  signal(hello: Hello, input: unknown, leaseFor: (id: string) => Partial<MetroDiagnosticsLease> | undefined) {
    if (!hello.capabilities.includes('diagnostics')) return;
    const parsed = diagnosticFrameSchema.safeParse(input);
    if (!parsed.success || parsed.data.hostRunId !== hello.hostRunId) return;
    const frame = parsed.data;
    const signal = frame.diagnostic;
    if (!('requestId' in frame)) {
      const { event } = this.append(hello, { scope: 'host' }, describe(signal));
      const issues = this.hostIssues.get(hello) ?? new Map<string, DiagnosticEvent>();
      issues.set(event.code, event);
      this.hostIssues.set(hello, issues);
      return;
    }
    const state = this.records.get(frame.requestId);
    if (!state || state.hello !== hello || !same(state.address, frame) ||
        (state.phase !== 'live' && state.phase !== 'sent')) return;
    const row = this.record(state, describe(signal));
    state.accept(signal, row.event);
    if (!('frames' in signal) || !signal.frames || !signal.bundleId) return;
    const lease = leaseFor(frame.sessionId);
    if (!lease?.symbolicate) return;
    void Promise.resolve().then(() => lease.symbolicate!(signal)).then(frames => {
      // A rejected reset archives the attempt while its original lease stays live.
      // Enrich only this retained row, never the current runtime by name.
      if (leaseFor(frame.sessionId) !== lease || !this.rows.includes(row)) return;
      const result = sourceFramesSchema.safeParse(frames);
      if (!result.success || !result.data.length) return;
      row.event.frames = result.data;
      const size = Buffer.byteLength(JSON.stringify(row.event));
      this.bytes += size - row.size;
      row.size = size;
      this.trim();
    }).catch(() => { /* Keep the original event when the map is unavailable. */ });
  }

  metro(hello: Hello, { workerId, event }: Parameters<MetroReporter>[0]) {
    const signal = metroSignalSchema.safeParse(event);
    if (!signal.success) return;
    const { event: shared } = this.append(hello, { scope: 'metro', workerId }, { ...describe(signal.data),
      ...(signal.data.frames && { frames: signal.data.frames }) });
    for (const state of this.records.values()) {
      if (state.hello !== hello || state.ended || state.workerId !== workerId) continue;
      // Every lease of this live worker references the same issue map.
      if (event.code === 'METRO_BUILD_OK') {
        for (const code of ['METRO_BUILD', 'BABEL_TRANSFORM', 'MODULE_RESOLUTION', 'HMR_ERROR']) {
          state.metroIssues.delete(code);
        }
      } else state.metroIssues.set(event.code, shared);
      break;
    }
  }

  disconnect(hello: Hello, device?: string, lookup?: Lookup) {
    for (const state of this.records.values()) {
      if (state.hello !== hello || state.ended) continue;
      state.phase = 'disconnected';
      this.archive(state);
    }
    this.append(hello, { scope: 'host' }, { level: 'error', code: 'HOST_DISCONNECTED', source: 'core',
      stage: 'connection', reason: 'Соединение с хостом потеряно. Причина неизвестна.',
      hint: 'Проверьте устройство через doctor и состояние хоста.', retryable: false });
    if (!device || !lookup) return;
    void lookup(device).then(check => {
      if (this.stopping) return;
      const available = check.ok && check.value === device;
      const missing = !check.ok && check.issue && ['DEVICE_NOT_FOUND', 'DEVICE_STOPPED', 'DEVICE_OFFLINE',
        'DEVICE_UNAVAILABLE', 'DEVICE_UNAUTHORIZED', 'NO_RUNTIME', 'RUNTIME_UNAVAILABLE', 'NO_AVD', 'NO_DEVICES'].includes(check.issue.code);
      this.devices.set(hello.hostRunId, available ? 'available' : missing ? 'unavailable' : 'unknown');
      if (this.devices.size > 128) this.devices.delete(this.devices.keys().next().value!);
      if (!check.ok && check.issue) this.append(hello, { scope: 'host' }, deviceFailure(check.issue));
    }).catch(() => { /* A failed probe cannot establish device absence. */ });
  }

  private matches(event: DiagnosticEvent, state: RuntimeState) {
    if (event.hostRunId !== state.address.hostRunId) return false;
    if (event.scope === 'host') return true;
    if (event.scope === 'metro') return event.workerId === state.workerId;
    return event.requestId === state.requestId;
  }

  private page(state: RuntimeState, op: 'logs' | 'errors', since: number) {
    const oldestCursor = this.rows[0]?.event.seq ?? this.seq + 1;
    const events: DiagnosticEvent[] = [], shared: DiagnosticEvent[] = [];
    let nextCursor = Math.max(since, oldestCursor - 1);
    for (const { event } of this.rows) {
      if (event.seq <= since) continue;
      if (events.length + shared.length === PAGE) break;
      nextCursor = event.seq;
      if (!this.matches(event, state) || (op === 'errors' && event.level === 'info' && !event.dropped)) continue;
      (event.scope === 'runtime' ? events : shared).push(event);
    }
    return { ok: true as const, op, historyId: this.id, address: state.address, runtimeId: state.requestId,
      events, shared, oldestCursor, nextCursor, lost: Math.max(0, oldestCursor - 1 - since),
      hasMore: nextCursor < this.seq, ended: state.ended };
  }

  private health(state: RuntimeState) {
    return { address: state.address, runtimeId: state.requestId, platform: state.hello.platform ?? 'android',
      status: state.status, phase: state.phase, device: this.devices.get(state.address.hostRunId) ?? 'unknown',
      coverage: state.coverage,
      connection: state.phase === 'disconnected' ? 'lost' : state.ended ? 'unknown' : 'connected',
      sharedActive: [...state.hostIssues.values(), ...state.activeMetroIssues],
      active: Array.from(state.active.values()), lastConfirmed: state.lastConfirmed, lastFailure: state.lastFailure };
  }

  async query(command: DiagnosticCommand, signal: AbortSignal) {
    const state = this.find(command.target);
    if (!state) return failure('NOT_FOUND', 'Нет данных о сессии');
    const deadline = performance.now() + timeout(command);
    if (command.op === 'logs' || command.op === 'errors') {
      const since = command.since ?? 0;
      if ((command.historyId && this.id !== command.historyId) || since > this.seq) {
        return failure('STALE_CURSOR', 'Курсор недействителен для текущей истории');
      }
      if (command.runtimeId && state.requestId !== command.runtimeId) return failure('STALE_SESSION', 'Runtime сменился');
      while (command.op === 'logs' && command.follow && !state.ended && !signal.aborted && !this.stopping &&
          since === this.seq && performance.now() < deadline) await this.changed(signal, deadline - performance.now());
      return this.page(state, command.op, since);
    }
    if (command.op === 'wait') {
      while (true) {
        if (signal.aborted || this.stopping) return failure('CANCELLED', 'Ожидание отменено');
        if (state.ended || !state.supported || performance.now() >= deadline) {
          return { ...failure(!state.supported ? 'UNSUPPORTED' : state.ended ? 'STALE_SESSION' : 'TIMEOUT',
            'Исправное состояние не подтверждено'), health: this.health(state) };
        }
        if (state.status === 'healthy') break;
        await this.changed(signal, deadline - performance.now());
      }
    }
    const report = { ok: true as const, op: command.op, ...this.health(state) };
    if (command.op !== 'diagnose') return report;
    const recent = this.rows.map(r => r.event).filter(event => this.matches(event, state));
    const attempts = Array.from(this.records.values()).filter(r => r.address.hostRunId === state.address.hostRunId &&
      r.address.sessionId === state.address.sessionId && r !== state && ['failed', 'unknown'].includes(r.phase));
    return { ...report, resources: state.resources, last: state.last,
      recent: recent.filter(e => e.scope === 'runtime').slice(-16),
      shared: recent.filter(e => e.scope !== 'runtime').slice(-16),
      attempts: attempts.slice(-8).map(r => ({ runtimeId: r.requestId, phase: r.phase, address: r.address,
        events: this.rows.filter(row => row.event.requestId === r.requestId).slice(-8).map(row => row.event) })) };
  }
}
export type DiagnosticResult = Awaited<ReturnType<History['query']>>;
