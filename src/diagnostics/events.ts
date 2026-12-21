import type { DiagnosticSignal, SourceFrame } from '../diagnostics-protocol.js';
import type { Address } from '../commands.js';
import type { Failure, Platform, Request } from '../protocol.js';
import type { EnvironmentIssue } from '../build/diagnostics.js';

type Level = 'info' | 'warning' | 'error' | 'fatal';
type Entry = [Level, string, string, boolean];
const check = 'Check diagnose output and fix the underlying issue in the project.';
const restart = 'Fix the cause and use reset to create a new generation.';
const confirm = 'Compare health with the last confirmed state.';
const build = 'Check the file and fix the Metro build.';
const entries = {
  JS_EXCEPTION: ['error', 'JavaScript exception', restart, false],
  JS_REJECTION: ['error', 'Unhandled promise rejection', restart, false],
  JS_COVERAGE_INCOMPLETE: ['warning', 'Incomplete JavaScript observation', restart, false],
  REACT_ERROR: ['error', 'React render error', 'Fix the render and wait for a successful update.', false],
  REACT_WARNING: ['warning', 'React warning', check, false],
  REACT_COMMIT: ['info', 'React render confirmed', confirm, false],
  CONSOLE_LOG: ['info', 'console.log message', confirm, false],
  CONSOLE_WARNING: ['warning', 'console.warn warning', check, false],
  CONSOLE_ERROR: ['error', 'console.error called', check, false],
  HMR_ERROR: ['error', 'Hot update failed', build, false],
  HMR_APPLIED: ['info', 'Update applied', 'Wait for a successful render.', false],
  NATIVE_LOAD_FAILED: ['error', 'Could not load the app', restart, false],
  NATIVE_READY: ['info', 'App surface mounted', confirm, false],
  NATIVE_RUNTIME_ERROR: ['error', 'Native runtime error', restart, false],
  NATIVE_FATAL: ['fatal', 'Fatal native host error', restart, false],
  NATIVE_COVERAGE_INCOMPLETE: ['warning', 'Incomplete native runtime observation', restart, false],
  METRO_CONFIG: ['error', 'Metro configuration error', build, false],
  METRO_START: ['error', 'Metro failed to start', build, true],
  METRO_EXIT: ['error', 'Metro process exited', 'Recreate the sessions for this project.', false],
  METRO_BUILD: ['error', 'Metro build error', build, false],
  BABEL_TRANSFORM: ['error', 'Babel transform error', build, false],
  MODULE_RESOLUTION: ['error', 'Could not resolve module', 'Check the import path and dependencies.', false],
  METRO_BUILD_OK: ['info', 'Metro build finished', confirm, false],
} satisfies Record<DiagnosticSignal['code'], Entry>;

export type Detail = {
  source: DiagnosticSignal['source'] | 'core' | 'android' | 'ios';
  level: Level; stage: string; code: string; reason: string; hint: string; retryable: boolean;
  frames?: SourceFrame[]; dropped?: number; logDropped?: number; commitSeq?: number;
  operation?: Request['op']; outcome?: 'rejected' | 'unknown';
};
export type DiagnosticEvent = Detail & {
  seq: number; at: number; platform: Platform; hostRunId: string;
  scope: 'host' | 'metro' | 'runtime'; address?: Address; requestId?: string; workerId?: string;
};
export function describe(event: DiagnosticSignal): Detail {
  const { source, stage, code, dropped } = event;
  const [normal, reason, hint, retryable] = entries[code];
  const level = 'fatal' in event && event.fatal ? 'fatal' : normal;
  return { source, stage, code, level, reason, hint: level === 'fatal' ? restart : hint, retryable, ...(dropped && { dropped }),
    ...('logDropped' in event && event.logDropped && { logDropped: event.logDropped }),
    ...('commitSeq' in event && { commitSeq: event.commitSeq }) };
}

export function commandFailure(reply: Failure, stage: string): Detail {
  const { code, outcome } = reply.error;
  const unknown = outcome === 'unknown';
  return { source: 'core', level: 'error', stage, code, outcome, operation: reply.op,
    reason: unknown ? 'Sent command outcome unknown' : 'Command rejected',
    hint: unknown ? 'Check the actual state before retrying.' : confirm,
    retryable: !unknown && ['TIMEOUT', 'WINDOW_BUSY', 'SESSION_BUSY'].includes(code) };
}

export function deviceFailure(issue: EnvironmentIssue): Detail {
  const { code, reason, stage, source, hint, retryable } = issue;
  return { code, reason, stage, source, hint, retryable, level: 'error' };
}
