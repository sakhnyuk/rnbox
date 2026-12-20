import type { Failure, Observation } from './index.js';

const codes = new Set(['NOT_FOUND', 'SESSION_BUSY', 'BUSY', 'DISCONNECTED', 'TIMEOUT', 'UNSUPPORTED',
  'NOT_ACTIONABLE', 'SECURE', 'AMBIGUOUS', 'NO_ROOT', 'AMBIGUOUS_ROOT',
  'STALE_REF', 'STALE_TARGET', 'CLOSED', 'BAD_RESPONSE', 'HOST_ERROR', 'INVALID_OPTIONS', 'UNAVAILABLE',
  'PENDING_REQUESTS', 'CONDITION_FAILED', 'NO_ACTION', 'WINDOW_EXCEEDED', 'SCENARIO_FAILED']);

export function failure({ stage, code, outcome }: Failure): Failure {
  if (!['status','read','network','start','scenario','stop','verify'].includes(stage))
    throw Error('Invalid failure stage');
  return { stage, code: codes.has(code) ? code : 'UNKNOWN', outcome: outcome === 'rejected' ? outcome : 'unknown' };
}

export function count(n: number) {
  return Number.isSafeInteger(n) && n >= 0;
}

export function network({ count: total, done, pending, dropped, complete }: NonNullable<Observation['xhr']>) {
  if (![total, done, pending, dropped].every(count)) throw Error('Invalid XHR counts');
  return { count: total, done, pending, dropped,
    complete: complete === true && done + pending <= total && !pending && !dropped };
}

export function validate(o: Observation) {
  if (o.version !== 1 || typeof o.record !== 'boolean' || typeof o.confirmed !== 'boolean' ||
      typeof o.complete !== 'boolean' || (o.actions !== undefined && !count(o.actions)) ||
      [o.conditionMs, o.windowMs, o.startMs, o.stopMs].some(n => n !== undefined && (!Number.isFinite(n) || n < 0)))
    throw Error('Invalid observation');
}
