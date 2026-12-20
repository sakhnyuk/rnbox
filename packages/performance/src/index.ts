import type { AppClient, Profile } from '@rnbox/client';

export { analyze, type Analysis } from './analyze.js';
export { summarize, type Attempt, type SeriesReport } from './series.js';

export type ProfileClient = Pick<AppClient, 'status' | 'profile'> & Partial<Pick<AppClient, 'network'>>;
export type Failure = {
  stage: 'status' | 'read' | 'network' | 'start' | 'scenario' | 'stop' | 'verify';
  code: string;
  outcome: 'unknown' | 'rejected';
};
export type Observation = {
  version: 1;
  record: boolean;
  confirmed: boolean;
  complete: boolean;
  // Opt in only for an isolated workload with all input routed through action().
  isolated?: boolean;
  actions?: number;
  conditionMs?: number;
  windowMs?: number;
  startMs?: number;
  stopMs?: number;
  profile?: Profile;
  xhr?: { count: number; done: number; pending: number; dropped: number; complete: boolean };
  failure?: Failure;
  cleanup?: Failure;
};
export { measure, type MeasureOptions, type Scenario } from './measure.js';
