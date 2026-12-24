import { setTimeout as sleep } from 'node:timers/promises';
import { AppError, type AppStatus, type NetworkResult, type ProfileMode } from '@rnbox/client';
import { checkedProfile } from './analyze.js';
import { failure } from './input.js';
import type { Failure, Observation, ProfileClient } from './index.js';

export type MeasureOptions = {
  record: boolean;
  timeoutMs?: number;
  isolated?: boolean;
  settleMs?: number;
  windowMs?: number;
};
export type Scenario = (context: {
  signal: AbortSignal;
  remainingMs(): number;
  action<T>(send: () => Promise<T>): Promise<T>;
}) => Promise<void>;

function error(stage: Failure['stage'], cause: unknown): Failure {
  return failure(cause instanceof AppError ? { stage, code: cause.code, outcome: cause.outcome } :
    { stage, code: stage === 'scenario' ? 'SCENARIO_FAILED' : 'UNKNOWN', outcome: 'unknown' });
}

// The recorder counts evictions of old rows too. Verify the surviving prefix
// before claiming coverage of this window. Never clear another client's history.
function networkDelta(before: NetworkResult, after: NetworkResult) {
  const evicted = after.dropped - before.dropped;
  const retained = before.requests.slice(Math.max(0, evicted));
  const last = before.requests.at(-1)?.id ?? 0;
  const fresh = after.requests.filter(r => r.id > last);
  const dropped = Math.max(0, evicted - before.requests.length);
  const continuous = 'generation' in before ? 'generation' in after && before.generation === after.generation
    : !('generation' in after);
  const complete = continuous && evicted >= 0 && !before.reason && !after.reason && !dropped &&
    !after.pendingRequests && !fresh.some(r => r.state === 'pending') &&
    retained.length + fresh.length === after.requests.length &&
    retained.every((r,i) => after.requests[i]?.id === r.id) &&
    fresh.every((r,i) => r.id === (last || fresh[0]!.id - 1) + i + 1);
  return { complete, count: fresh.length, done: fresh.filter(r => r.state === 'done').length,
    pending: after.pendingRequests, dropped };
}

const active = new WeakSet<ProfileClient>();

/** The caller owns app. Resolve scenario only after checking the desired state.
 * Route every write through action, using refs from the same connection.
 * Arbitrary work outside action must cooperate with cancellation. */
export async function measure(app: ProfileClient, options: MeasureOptions, scenario: Scenario): Promise<Observation> {
  const { record, timeoutMs = 10000, windowMs, settleMs = 0, isolated = false } = options;
  if (![timeoutMs, settleMs, windowMs ?? 0].every(Number.isInteger) || timeoutMs < 1 || timeoutMs > 55000 ||
      settleMs < 0 || settleMs >= timeoutMs || typeof record !== 'boolean' || typeof isolated !== 'boolean' ||
      (windowMs !== undefined && (windowMs < 1 || windowMs >= timeoutMs || settleMs !== 0)))
    throw new AppError('INVALID_OPTIONS');
  if (active.has(app)) throw new AppError('BUSY');
  active.add(app);
  const result: Observation = { version: 1, record, isolated, complete: false, confirmed: false, actions: 0 };
  const deadline = performance.now() + timeoutMs;
  const controller = new AbortController();
  const { signal } = controller;
  let stage: Failure['stage'] = 'status';
  let expected: AppStatus;
  let before: NetworkResult | undefined;
  let owned = false;
  let sending = false;
  let start: number | undefined;
  let actionFailure: Failure | undefined;

  function remainingMs() {
    const ms = Math.ceil(deadline - performance.now());
    if (ms < 1) throw new AppError('TIMEOUT', sending ? 'unknown' : 'rejected');
    return ms;
  }
  async function verify() {
    const s = await app.status({ timeoutMs: remainingMs() });
    if (!s.connected || s.targetId !== expected.targetId || s.runtime !== expected.runtime ||
        s.connectionId !== expected.connectionId || s.bridgeVersion !== expected.bridgeVersion ||
        s.mode !== expected.mode || s.platform !== expected.platform)
      throw new AppError('STALE_TARGET');
    remainingMs();
  }
  function profile(mode: ProfileMode, ms = remainingMs()) {
    return app.profile(mode, { expected, timeoutMs: ms });
  }
  async function idle() {
    try {
      await profile('read');
    } catch (e) {
      if (e instanceof AppError && e.code === 'NOT_FOUND' && e.outcome === 'rejected') return;
      throw e;
    }
    throw new AppError('SESSION_BUSY');
  }
  async function action<T>(send: () => Promise<T>) {
    signal.throwIfAborted();
    if (sending || actionFailure) throw new AppError('BUSY');
    sending = true;
    try {
      await verify();
      signal.throwIfAborted();
      start ??= performance.now();
      result.actions!++;
      return await send();
    } catch (e) {
      actionFailure = error('scenario', e);
      throw e;
    } finally {
      sending = false;
    }
  }
  async function run() {
    expected = await app.status({ timeoutMs: remainingMs() });
    if (!expected.connected) throw new AppError('DISCONNECTED');
    if (!expected.capabilities.profile) throw new AppError('UNSUPPORTED');
    stage = 'read';
    await idle();
    if (app.network && expected.capabilities.network) {
      stage = 'network';
      before = await app.network('read', { timeoutMs: remainingMs() });
      if (before.pendingRequests || before.requests.some(r => r.state === 'pending'))
        throw new AppError('PENDING_REQUESTS');
    }
    if (record) {
      stage = 'start';
      const t = performance.now();
      const started = await profile('start');
      if (!started.active) throw new AppError('BAD_RESPONSE', 'unknown');
      owned = true;
      result.startMs = performance.now() - t;
    }
    stage = 'verify';
    await verify();
    stage = 'scenario';
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new AppError('TIMEOUT', 'unknown')), remainingMs());
      });
      await Promise.race([scenario({ signal, remainingMs, action }), timeout]);
      remainingMs();
      if (sending || actionFailure) throw new AppError('SCENARIO_FAILED', 'unknown');
      if (start === undefined) throw new AppError('NO_ACTION');
      result.conditionMs = performance.now() - start;
      result.confirmed = true;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
    const end = windowMs === undefined ? performance.now() + settleMs : start + windowMs;
    if (windowMs !== undefined && result.conditionMs > windowMs) throw new AppError('WINDOW_EXCEEDED');
    if (end >= deadline) throw new AppError('TIMEOUT');
    while (performance.now() < end) await sleep(Math.ceil(end - performance.now()));
    result.windowMs = performance.now() - start;
    remainingMs();
  }

  try {
    try {
      await run();
    } catch (e) {
      result.failure = actionFailure ?? error(stage, e);
    } finally {
      controller.abort();
      if (owned) {
        const t = performance.now();
        try {
          // One stop only. An expired scenario gets a separate cleanup budget.
          const stopped = await profile('stop', result.failure ? 1500 : Math.max(1, Math.ceil(deadline - t)));
          if (stopped.active) throw new AppError('BAD_RESPONSE', 'unknown');
          result.profile = checkedProfile(stopped);
        } catch (e) {
          result.cleanup = error('stop', e);
        }
        result.stopMs = performance.now() - t;
      }
    }
    if (result.failure || result.cleanup) return result;
    stage = 'verify';
    await verify();
    if (before && app.network) {
      stage = 'network';
      result.xhr = networkDelta(before, await app.network('read', { timeoutMs: remainingMs() }));
    }
    stage = 'read';
    await idle();
    stage = 'verify';
    await verify();
    result.complete = true;
  } catch (e) {
    result.failure = error(stage, e);
  } finally {
    active.delete(app);
  }
  return result;
}
