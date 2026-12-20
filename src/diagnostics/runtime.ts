import type { Address } from '../commands.js';
import type { DiagnosticFrame } from '../diagnostics-protocol.js';
import type { Hello, Response } from '../protocol.js';
import { resourceMap } from '../resource-protocol.js';
import type { DiagnosticEvent } from './events.js';

type Snapshot = {
  tree?: { at: number; revision: number; nodes: number; omitted: number; source: string; commitSeq?: number };
  route?: { at: number; revision: number; name?: string };
  react?: { at: number; commitSeq: number; components: number; omitted: number };
  network?: { at: number; pendingRequests: number; failed: number; dropped: number };
  trace?: { at: number; pendingRequests: number; pendingHandlers: number; dropped: number };
  action?: { at: number; op: string; method: string; nativeConfirmed: string; handlerDelivered: string; changeObserved: string };
};

function safeRoute(value?: string) {
  return value && /^[\p{L}_][\p{L}\d_. -]{0,63}$/u.test(value) &&
    !/token|password|secret|bearer|[a-f0-9]{24}/i.test(value) ? value : undefined;
}

export class RuntimeState {
  phase: 'preparing' | 'sent' | 'live' | 'failed' | 'unknown' | 'retired' | 'disconnected' = 'preparing';
  hostIssues = new Map<string, DiagnosticEvent>();
  metroIssues = new Map<string, DiagnosticEvent>();
  readonly active = new Map<string, DiagnosticEvent>();
  readonly last: Snapshot = {};
  workerId?: string;
  lastConfirmed?: { at: number; op: string };
  lastFailure?: DiagnosticEvent;
  readonly supported: boolean;
  incomplete = false;
  private commit = 0;
  private applied: { revision: string; seq: number } | undefined;
  private recoveredThrough = 0;
  private lastRevision: string | undefined;
  constructor(readonly address: Address, readonly requestId: string, readonly name: string,
    readonly hello: Hello, readonly resources = resourceMap(hello.sharedResources)) {
    this.supported = hello.capabilities.includes('diagnostics');
  }

  get ended() {
    return this.phase === 'retired' || this.phase === 'disconnected' || this.phase === 'failed' || this.phase === 'unknown';
  }

  get coverage() {
    if (!this.supported) return 'unsupported';
    if (this.incomplete) return 'incomplete';
    return this.commit ? 'enabled' : 'unconfirmed';
  }

  get activeMetroIssues() {
    return [...this.metroIssues.values()].filter(event =>
      event.seq > this.recoveredThrough || event.code === 'METRO_EXIT');
  }

  get status(): 'healthy' | 'unhealthy' | 'unknown' {
    if (this.phase !== 'live' || !this.supported) return 'unknown';
    if (this.active.size) return 'unhealthy';
    if (this.hostIssues.size) return 'unknown';
    if (this.activeMetroIssues.length) return 'unknown';
    return this.commit && !this.incomplete ? 'healthy' : 'unknown';
  }

  accept(signal: DiagnosticFrame['diagnostic'], event: DiagnosticEvent) {
    const { code } = signal;
    if (signal.dropped || code.endsWith('_COVERAGE_INCOMPLETE')) {
      this.incomplete = true;
      this.applied = undefined;
    }
    if (event.level === 'error' || event.level === 'fatal') {
      this.lastFailure = event;
      this.applied = undefined;
      // console.error alone does not prove that a runtime stopped working.
      if (code !== 'CONSOLE_ERROR' && this.active.get(code)?.level !== 'fatal') this.active.set(code, event);
    }
    if (code === 'HMR_APPLIED') {
      this.applied = signal.revisionId !== this.lastRevision ?
        { revision: signal.revisionId, seq: event.seq } : undefined;
      this.lastRevision = signal.revisionId;
    }
    if (code !== 'REACT_COMMIT' || signal.commitSeq <= this.commit) return;
    this.commit = signal.commitSeq;
    if (this.applied && signal.revisionId === this.applied.revision) {
      // A refresh can prove recovery for this runtime before the worker serves another full bundle.
      this.recoveredThrough = this.applied.seq;
      for (const key of ['REACT_ERROR', 'HMR_ERROR']) {
        if (this.active.get(key)?.level !== 'fatal') this.active.delete(key);
      }
    }
    this.applied = undefined;
  }

  observe(reply: Response) {
    if (!reply.ok) return;
    const at = Date.now();
    this.lastConfirmed = { at, op: reply.op };
    switch (reply.op) {
      case 'inspect': {
        const { revision, source, nodes, omitted, route, commitSeq } = reply.tree;
        this.last.tree = { at, revision, source, nodes: nodes.length, omitted: omitted ?? 0,
          ...(commitSeq !== undefined && { commitSeq }) };
        if (route) {
          const name = safeRoute(route.name);
          this.last.route = { at, revision, ...(name && { name }) };
        }
        break;
      }
      case 'react': {
        const { commitSeq, components, omitted } = reply.react;
        this.last.react = { at, commitSeq, components: components.length, omitted };
        break;
      }
      case 'network': {
        const { pendingRequests, requests, dropped } = reply.network;
        this.last.network = { at, pendingRequests, dropped, failed: requests.filter(r =>
          r.state === 'error' || r.state === 'timeout' || (r.status ?? 0) >= 400).length };
        break;
      }
      case 'trace': {
        const { pendingRequests, pendingHandlers, dropped } = reply.trace;
        this.last.trace = { at, pendingRequests, pendingHandlers, dropped };
        break;
      }
      case 'press': case 'fill': case 'back': {
        const { method, nativeConfirmed, handlerDelivered, changeObserved } = reply.action;
        this.last.action = { at, op: reply.op, method, nativeConfirmed, handlerDelivered, changeObserved };
      }
    }
  }
}
