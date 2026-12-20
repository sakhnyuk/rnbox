import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export class Failure extends Error {
  constructor(code, details = {}) {
    super(code);
    this.details = { code, ...details };
  }
}

export function check(condition, code, details) {
  if (!condition) throw new Failure(code, details);
}

export function failure(error) {
  if (error instanceof Failure) return error.details;
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return { code: 'CANCELLED_OR_TIMEOUT' };
  // SDK or filesystem errors can contain private paths and command data.
  return { code: 'RUNNER_ERROR', ...(typeof error.code === 'string' && { cause: error.code }) };
}

function address({ hostRunId, sessionId, generation }) {
  return { hostRunId, sessionId, generation };
}

function accepted(reply) {
  if (!reply.ok) throw new Failure(reply.error?.code ?? 'REQUEST_FAILED', {
    outcome: reply.error?.outcome ?? 'unknown',
  });
  return reply;
}

// All cases share one budget. Keep part of it for cleanup even after SIGINT.
export class Sessions {
  constructor(client, timeoutMs, signal) {
    this.client = client;
    this.deadline = performance.now() + timeoutMs;
    this.workEnd = this.deadline - Math.min(15_000, timeoutMs / 5);
    this.signal = signal;
    this.owned = new Set();
  }

  budget(cleanup = false) {
    const timeoutMs = Math.floor((cleanup ? this.deadline : this.workEnd) - performance.now());
    check(timeoutMs > 0, 'DEADLINE');
    const timer = AbortSignal.timeout(timeoutMs);
    const signal = cleanup || !this.signal ? timer : AbortSignal.any([timer, this.signal]);
    signal.throwIfAborted();
    return { timeoutMs, signal };
  }

  async request(command, cleanup = false) {
    const { timeoutMs, signal } = this.budget(cleanup);
    const limit = command.op === 'wait' ? Math.min(timeoutMs, 30_000) : timeoutMs;
    const input = command.op === 'list' ? command : { ...command, timeoutMs: limit };
    return accepted(await this.client.request(input, signal));
  }

  async attach(spec, roots, build) {
    const { host, sessions, mode } = await this.request({ op: 'list' });
    check(host?.platform === spec.platform, 'WRONG_HOST');
    check(!build || host.buildKey === build.key, 'WRONG_BUILD');
    check(!sessions.some(s => roots.includes(s.project)), 'PROJECT_BUSY');
    this.host = host;
    return { mode, buildKey: host.buildKey, sharedResources: host.sharedResources };
  }

  async list(cleanup = false) {
    const state = await this.request({ op: 'list' }, cleanup);
    check(state.host?.hostRunId === this.host.hostRunId, 'HOST_CHANGED');
    return state;
  }

  async create(project, name = 'pg-' + randomUUID(), requireIsolated) {
    const slot = { project, name, pending: 'create' };
    this.owned.add(slot);
    let reply;
    try {
      reply = await this.request({ op: 'create', project, name, ...(requireIsolated && { requireIsolated }) });
    } catch (error) {
      if (error.details?.outcome === 'rejected') this.owned.delete(slot);
      throw error;
    }
    check(reply.hostRunId === this.host.hostRunId, 'HOST_CHANGED');
    slot.target = address(reply);
    slot.pending = undefined;
    return slot;
  }

  async reset(slot) {
    slot.pending = 'reset';
    const reply = await this.request({ op: 'reset', target: slot.target });
    check(reply.nextGeneration === slot.target.generation + 1, 'WRONG_GENERATION');
    slot.target = { ...slot.target, generation: reply.nextGeneration };
    slot.pending = undefined;
  }

  async destroy(slot) {
    slot.pending = 'destroy';
    await this.request({ op: 'destroy', target: slot.target });
    this.owned.delete(slot);
  }

  async screenshot(target, out) {
    const before = (await this.list()).window;
    const { metadata } = accepted(await this.client.screenshot(target, { out, ...this.budget() }));
    const after = (await this.list()).window;
    check(isDeepStrictEqual(before.owner, after.owner) && before.pinned === after.pinned &&
      !after.uncertain, 'WINDOW_NOT_RESTORED');
    check(metadata.image.platform === this.host.platform, 'WRONG_SCREENSHOT');
    const { osVersion, revision, source } = metadata.image;
    return { osVersion, revision, source };
  }

  async cleanup() {
    const errors = [];
    for (const slot of this.owned) {
      try {
        // A cancelled request can commit before its reply arrives. Reconcile by run,
        // random name, path and (if issued) session id. Never destroy by name.
        const { sessions } = await this.list(true);
        const found = sessions.find(s => s.name === slot.name);
        if (!found && slot.pending === 'destroy') continue;
        check(found && found.project === slot.project && found.hostRunId === this.host.hostRunId,
          'SESSION_UNCONFIRMED');
        if (slot.target) {
          check(found.sessionId === slot.target.sessionId &&
            (found.generation === slot.target.generation ||
              (slot.pending === 'reset' && found.generation === slot.target.generation + 1)), 'SESSION_CHANGED');
        } else {
          check(slot.pending === 'create' && found.generation === 1, 'SESSION_UNCONFIRMED');
        }
        await this.request({ op: 'destroy', target: address(found) }, true);
      } catch (error) {
        errors.push({ name: slot.name, ...failure(error) });
      }
    }
    this.owned.clear();
    return errors;
  }
}
