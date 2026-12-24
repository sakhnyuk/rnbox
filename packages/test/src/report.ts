import { AppError, eventPage, type AppAction, type AppClient, type AppIdentity, type AppStatus, type Timeout } from '@rnbox/client';

export type TestClient = Pick<AppClient, 'status' | 'inspect' | 'press' | 'fill' | 'waitFor'> &
  Partial<Pick<AppClient, 'logs' | 'errors' | 'owners'>>;
export type Stage = 'find' | 'press' | 'fill' | 'owners' | 'wait' | 'check';
type Comparison = 'equal' | 'different' | 'unavailable';
export type Observation = {
  expected: 'present' | 'absent';
  match: 'none' | 'one' | 'multiple' | 'unobserved';
  value?: Comparison;
  text?: Comparison;
  satisfied: boolean;
};
type Summary = 'disabled' | 'missing' | 'unavailable' | 'skipped' | {
  count: number;
  lost: number;
  dropped: number;
  hasMore: boolean;
};
export type TestReport = {
  stage: Stage;
  code: string;
  outcome: 'unknown' | 'rejected';
  hint: string;
  elapsedMs: number;
  runtime?: string;
  conditions: Observation[];
  lastAction?: AppAction;
  diagnostics: { errors: Summary; logs: Summary };
};

export class TestFailure extends Error {
  constructor(readonly report: TestReport) {
    super(`${report.stage}: ${report.code}. ${report.hint}`);
    this.name = 'TestFailure';
  }
}

type ScopedIdentity = AppIdentity;

export function verify(expected: ScopedIdentity, actual: ScopedIdentity) {
  if (expected.targetId !== actual.targetId || expected.runtime !== actual.runtime ||
      expected.connectionId !== actual.connectionId) throw new AppError('STALE_TARGET');
}

// Keep the original failure even if diagnostics are incomplete or disappear.
// Pages are historical context, never evidence that an action took effect.
export async function diagnostics(client: TestClient, origin: AppStatus | undefined,
  budget: () => Timeout, skip: boolean): Promise<TestReport['diagnostics']> {
  async function summary(op: 'errors' | 'logs'): Promise<Summary> {
    if (!origin) return 'skipped';
    if (!origin.capabilities[op]) {
      const reason = origin.limitations[op];
      return reason === 'disabled' || reason === 'missing' ? reason : 'unavailable';
    }
    if (skip || !client[op]) return 'skipped';
    try {
      const before = await client.status(budget());
      verify(origin, before);
      if (!before.connected || !before.capabilities[op]) return 'unavailable';
      const page = eventPage.parse(await client[op](budget()));
      const after = await client.status(budget());
      verify(origin, after);
      if (!after.connected) return 'unavailable';
      return { count: page.events.length, lost: page.lost, hasMore: page.hasMore,
        dropped: page.events.reduce((n, event) => n + (event.dropped ?? 0), 0) };
    } catch {
      skip = true;
      return 'unavailable';
    }
  }
  return { errors: await summary('errors'), logs: await summary('logs') };
}

// AppError.code is typed as string, including for errors from the Hosted daemon.
const codes = new Set([
  'NO_ROOT', 'AMBIGUOUS_ROOT', 'NOT_ACTIONABLE', 'STALE_REF', 'STALE_TARGET', 'SECURE',
  'AMBIGUOUS', 'NOT_FOUND', 'UNSUPPORTED', 'UNAVAILABLE', 'TIMEOUT', 'DISCONNECTED', 'BUSY',
  'HOST_ERROR', 'PROBE_ERROR', 'BAD_RESPONSE', 'CLOSED', 'SESSION_BUSY', 'INVALID_OPTIONS',
  'INVALID_REQUEST', 'NO_LISTENER', 'DISCOVERY_FAILED', 'CONDITION_FAILED',
]);

export function safeError(error: unknown, writing: boolean) {
  const known = error instanceof AppError;
  const code = known && codes.has(error.code) ? error.code : 'CLIENT_ERROR';
  return new AppError(code, (known ? error.outcome === 'unknown' : writing) ? 'unknown' : 'rejected');
}

export function safeRuntime(id?: string) {
  return id && /^(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|hosted-[0-9a-f]{32})$/i.test(id)
    ? { runtime: id } : {};
}
