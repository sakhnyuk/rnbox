import { randomUUID } from 'node:crypto';
import type { Address, SessionCommand, SessionResult, WindowOp, WindowStatus } from './commands.js';
import type { Failure, Hello, Request, Response } from './protocol.js';
import { failure, type SessionModel } from './sessions.js';

type WindowCommand = Extract<SessionCommand, { op: WindowOp }>;
type Base = Address & { version: 1; requestId: string; timeoutMs: number };
type Submit = (request: Request, deadline: number, wireDeadline?: number) => Promise<Response>;
export const CLEANUP_MS = 3000;
export interface WindowIO {
  signal?: AbortSignal;
  reserve?: (signal: AbortSignal) => Promise<boolean>;
  hold?: (address: Address, signal: AbortSignal, remaining: number) => Promise<boolean>;
}
interface Job {
  cmd: WindowCommand;
  base: Base;
  deadline: number;
  io: WindowIO;
  stop: AbortController;
  resolve: (reply: SessionResult) => void;
}
function address({ hostRunId, sessionId, generation }: Address): Address {
  return { hostRunId, sessionId, generation };
}
function reject(job: Job, code: Failure['error']['code'], reason: string, stage: string,
  outcome: Failure['error']['outcome'] = 'rejected'): Failure {
  const op = job.cmd.op === 'unpin' ? 'show' : job.cmd.op === 'withDevice' ? 'frame' : job.cmd.op;
  const safe = reason.slice(0, 512).replace(/(?:bearer\s+\S+|\w+:\/\/\S+|[0-9a-f]{64,}|[\x00-\x1f\x7f])/gi, '[redacted]').slice(0, 256);
  const result = failure({ ...job.base, op }, code, safe, outcome);
  result.error.diagnostics = { stage };
  return result;
}

export class WindowQueue {
  private readonly queue: Job[] = [];
  private active?: Job;
  private pinned = false;
  private blocked = false;
  private readonly reserved = new Set<string>();
  private closed = false;

  constructor(private readonly model: SessionModel, private readonly hello: Hello,
    private readonly now: () => number, private readonly submit: Submit,
    private readonly retire: (id: string) => void,
    private readonly acting: (address: Address) => boolean) {}

  status(): WindowStatus {
    return { owner: this.model.currentOwner(), pinned: this.pinned, active: this.active?.cmd.op ?? null,
      queued: this.queue.length, uncertain: this.blocked || this.model.windowUnknown };
  }

  blocks(request: Request) {
    const lifecycle = request.op === 'reset' || request.op === 'destroy';
    if (this.status().uncertain && lifecycle && this.model.currentOwner()?.sessionId === request.sessionId) {
      return failure(request, 'WINDOW_BUSY', 'Window state unknown, reconnect host');
    }
    if (lifecycle && this.pinned && this.model.currentOwner()?.sessionId === request.sessionId) {
      return failure(request, 'WINDOW_BUSY', 'Unpin the window first');
    }
    if (this.reserved.has(request.sessionId) && (lifecycle || ['press', 'fill', 'back'].includes(request.op))) {
      return failure(request, 'SESSION_BUSY', 'Session reserved by window operation');
    }
  }

  enqueue(cmd: WindowCommand, base: Base, deadline: number, io: WindowIO): Promise<SessionResult> {
    return new Promise(resolve => {
      const stop = new AbortController();
      const abort = () => stop.abort();
      const timer = setTimeout(() => stop.abort('deadline'), Math.max(0, Math.ceil(deadline - this.now())));
      const job: Job = { cmd, base, deadline, io, stop, resolve: reply => {
        clearTimeout(timer);
        io.signal?.removeEventListener('abort', abort);
        resolve(reply);
      } };
      if (io.signal?.aborted || this.closed) return job.resolve(this.cancelled(job));
      if (this.queue.length >= 64) return job.resolve(reject(job, 'WINDOW_BUSY', 'Window queue full', 'queue'));
      const denied = this.preflight(job);
      if (denied) return job.resolve(denied);
      io.signal?.addEventListener('abort', abort, { once: true });
      stop.signal.addEventListener('abort', () => {
        const index = this.queue.indexOf(job);
        if (index >= 0) {
          this.queue.splice(index, 1);
          job.resolve(this.cancelled(job));
        }
      }, { once: true });
      this.queue.push(job);
      this.pump();
    });
  }

  close() {
    this.closed = true;
    this.active?.stop.abort();
    for (const job of [...this.queue]) job.stop.abort();
  }

  private pump() {
    if (this.active || this.closed) return;
    const job = this.queue.shift();
    if (!job) return;
    this.active = job;
    void this.run(job).catch(() => {
      this.blocked = true;
      return reject(job, 'HOST_ERROR', 'Window operation failed, reconnect host', 'restore', 'unknown');
    }).then(reply => {
      this.reserved.clear();
      delete this.active;
      job.resolve(reply);
      this.pump();
    });
  }

  private preflight(job: Job) {
    const { base, cmd } = job;
    if (this.status().uncertain) return reject(job, 'WINDOW_BUSY', 'Window state unknown, reconnect host', 'queue');
    if (base.hostRunId !== this.hello.hostRunId ||
        !this.model.list().some(s => s.sessionId === base.sessionId && s.generation === base.generation)) {
      return reject(job, 'STALE_SESSION', 'Session generation changed', 'queue');
    }
    const owns = this.model.currentOwner()?.sessionId === base.sessionId;
    if (this.pinned && (!owns || cmd.op === 'hide' || cmd.op === 'withDevice')) {
      return reject(job, 'WINDOW_BUSY', 'Unpin the window first', 'queue');
    }
    const required: Request['op'][] = [];
    if (cmd.op === 'screenshot' || cmd.op === 'withDevice') {
      required.push('show', 'hide', 'cancelCapture', cmd.op === 'screenshot' ? 'screenshot' : 'frame');
      if (cmd.op === 'screenshot' && !cmd.ref) required.push('inspect');
    } else if (cmd.op !== 'unpin') {
      required.push(cmd.op);
      if (cmd.op === 'show' && cmd.switch) required.push('hide');
    }
    if (!required.every(op => this.hello.capabilities.includes(op))) {
      return reject(job, 'UNSUPPORTED', 'Host does not support this window operation', 'queue');
    }
  }

  private cancelled(job: Job, stage = 'queue') {
    if (this.closed) return reject(job, 'HOST_ERROR', 'Host disconnected', stage, 'unknown');
    return job.stop.signal.reason === 'deadline' || this.now() >= job.deadline ? reject(job, 'TIMEOUT', 'Window deadline exceeded', stage) :
      reject(job, 'CANCELLED', 'Window request cancelled', stage);
  }

  private stopped(job: Job) {
    return job.stop.signal.aborted || this.now() >= job.deadline;
  }

  private async run(job: Job): Promise<SessionResult> {
    const { cmd, base, io, deadline } = job;
    if (cmd.op === 'withDevice' && !io.hold) return reject(job, 'UNSUPPORTED', 'Device lease channel required', 'queue');
    if (cmd.op === 'screenshot' && io.reserve && !await io.reserve(job.stop.signal)) return this.cancelled(job);
    if (this.stopped(job)) return this.cancelled(job);
    const denied = this.preflight(job);
    if (denied) return denied;
    const previous = this.model.currentOwner();
    const owns = previous?.sessionId === base.sessionId;
    if (cmd.op === 'unpin') {
      if (!owns) return reject(job, 'WINDOW_BUSY', 'Not the window owner', 'queue');
      this.pinned = false;
      return { ...address(base), ok: true, op: 'unpin' };
    }
    if (cmd.op === 'show' && previous && !owns && !cmd.switch) {
      return reject(job, 'WINDOW_BUSY', 'Another session owns the window, use --switch', 'queue');
    }
    for (const target of [base, previous]) {
      if (!target) continue;
      const id = target.sessionId;
      if (this.acting(target) || this.model.busy(id)) return reject(job, 'SESSION_BUSY', 'Session is changing', 'queue');
      this.reserved.add(id);
    }
    if (cmd.op === 'screenshot' && cmd.ref) {
      const invalid = this.model.validate({ ...base, op: 'screenshot', revision: cmd.ref.revision, ref: cmd.ref });
      if (invalid && invalid.error.code !== 'WINDOW_BUSY') return invalid;
    }
    if (cmd.op === 'hide') {
      const hidden = await this.switch(base, 'hide', deadline);
      return hidden.ok ? hidden : reject(job, hidden.error.code, hidden.error.reason, 'switch', hidden.error.outcome);
    }
    const temporary = cmd.op !== 'show';
    let switched = false;
    let shown = false;
    let keep = false;
    let result: SessionResult;
    const work = async (): Promise<SessionResult> => {
      if (previous && !owns) {
        const hidden = await this.switch(previous, 'hide', deadline, temporary);
        if (!hidden.ok) return reject(job, hidden.error.code, hidden.error.reason, 'switch', hidden.error.outcome);
        switched = true;
      }
      if (this.stopped(job)) return this.cancelled(job, 'switch');
      if (!owns || cmd.op === 'show') {
        const visible = await this.switch(base, 'show', deadline);
        if (!visible.ok) return reject(job, visible.error.code, visible.error.reason, 'switch', visible.error.outcome);
        shown = !owns;
        if (this.stopped(job)) return this.cancelled(job, 'switch');
        if (cmd.op === 'show') {
          keep = true;
          if (cmd.pin) this.pinned = true;
          return visible;
        }
      }
      if (cmd.op === 'screenshot') return this.screenshot(job, cmd);
      const ready = await this.capture(job, { ...base, op: 'frame' });
      if (!ready.ok) return ready;
      const hold = io.hold;
      const remaining = Math.ceil(deadline - this.now());
      if (job.stop.signal.aborted || remaining <= 0) return this.cancelled(job, 'frame');
      if (!hold || !await hold(address(base), job.stop.signal, remaining)) {
        this.blocked = true;
        return reject(job, 'WINDOW_BUSY', 'Device release unconfirmed, reconnect host', 'cancel', 'unknown');
      }
      return { ...address(base), ok: true, op: 'withDevice' };
    };
    try {
      result = await work();
    } finally {
      if (!keep && !this.closed && !this.status().uncertain) {
        const cleanup = this.now() + CLEANUP_MS;
        if (shown && !(await this.switch(base, 'hide', cleanup)).ok) this.blocked = true;
        if (switched && previous && !this.blocked && !(await this.switch(previous, 'show', cleanup)).ok) this.blocked = true;
      }
    }
    if (this.status().uncertain) return result.ok || result.error.outcome !== 'unknown'
      ? reject(job, 'WINDOW_BUSY', 'Window restoration unconfirmed, reconnect host', 'restore', 'unknown') : result;
    if (this.stopped(job) && result.ok && !keep) return this.cancelled(job, 'restore');
    return result;
  }

  private async switch(target: Address, op: 'show' | 'hide', deadline: number, temporary = false) {
    const request = { version: 1 as const, ...address(target), requestId: randomUUID(),
      timeoutMs: Math.max(1, Math.ceil(deadline - this.now())), op, ...(temporary && {temporary: true as const}) };
    const reply = await this.submit(request, deadline);
    if (reply.ok && reply.op !== op) throw new Error('Unexpected window reply');
    return reply;
  }

  private async screenshot(job: Job, cmd: Extract<WindowCommand, {op:'screenshot'}>): Promise<SessionResult> {
    let ref = cmd.ref;
    let revision = ref?.revision;
    const { base } = job;
    if (!ref) {
      const requestId = randomUUID();
      const abort = () => this.retire(requestId);
      job.stop.signal.addEventListener('abort', abort, { once: true });
      const read = await this.submit({ ...base, op: 'inspect', requestId }, job.deadline)
        .finally(() => job.stop.signal.removeEventListener('abort', abort));
      if (this.stopped(job)) return this.cancelled(job, 'lookup');
      if (!read.ok) return reject(job, read.error.code, read.error.reason, 'lookup');
      if (read.op !== 'inspect') throw new Error('Unexpected inspect reply');
      revision = read.tree.revision;
      if (cmd.testID) {
        if (read.tree.omitted) return reject(job, 'UNSUPPORTED', 'Incomplete tree', 'lookup');
        const matches = read.tree.nodes.filter(n => n.testID === cmd.testID);
        if (matches.length !== 1) return reject(job, matches.length ? 'AMBIGUOUS' : 'NOT_FOUND',
          'Expected one matching testID', 'lookup');
        ref = { ...address(base), revision, elementId: matches[0]!.elementId };
      }
    }
    if (this.stopped(job)) return this.cancelled(job, 'lookup');
    return this.capture(job, { ...base, op: 'screenshot', revision: revision!, ...(ref && { ref }) });
  }

  private async capture(job: Job, request: Request): Promise<SessionResult> {
    const { stop, deadline, base } = job;
    // The native deadline stays unchanged. Keep a separate grace period for a terminal
    // reply or cancel acknowledgement, without admitting another owner meanwhile.
    const terminal = this.submit({ ...request, timeoutMs: base.timeoutMs + CLEANUP_MS }, deadline + CLEANUP_MS, deadline);
    const cancelled = Promise.withResolvers<Response>();
    const abort = () => {
      if (this.closed) return;
      const end = this.now() + CLEANUP_MS;
      const cancel = { ...base, op: 'cancelCapture' as const, timeoutMs: CLEANUP_MS,
        requestId: randomUUID(), captureId: request.requestId };
      void this.submit(cancel, end).then(reply => {
        if (reply.ok) cancelled.resolve(reply);
      });
      const timer = setTimeout(() => cancelled.resolve(reject(job, 'TIMEOUT', 'Cancellation unconfirmed', 'cancel', 'unknown')), CLEANUP_MS);
      void Promise.race([terminal, cancelled.promise]).then(() => clearTimeout(timer));
    };
    stop.signal.addEventListener('abort', abort, { once: true });
    if (stop.signal.aborted) abort();
    try {
      const reply = await Promise.race([terminal, cancelled.promise]);
      if (reply.op === 'cancelCapture' || (!reply.ok && reply.error.outcome === 'unknown')) {
        this.retire(request.requestId);
        if (!reply.ok) {
          this.blocked = true;
          return reject(job, reply.error.code, 'Capture completion unconfirmed, reconnect host', 'cancel', 'unknown');
        }
      }
      if (this.stopped(job)) return this.cancelled(job, 'capture');
      if (!reply.ok) return reject(job, reply.error.code, reply.error.reason, 'capture', reply.error.outcome);
      if (reply.op !== 'screenshot' && reply.op !== 'frame') throw new Error('Unexpected capture reply');
      return reply;
    } finally {
      stop.signal.removeEventListener('abort', abort);
    }
  }
}
