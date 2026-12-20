import { count, failure, network } from './input.js';
import { analyze } from './analyze.js';
import type { Observation } from './index.js';

// condition identifies the device, build, scenario, seed and window configuration.
// peer is an opaque local key for the target, runtime and connection generation.
export type Attempt = {
  platform: 'ios' | 'android';
  mode: 'hosted' | 'embedded';
  peer: number;
  condition: number;
  variant: number;
  pair: number;
  order: 1 | 2;
  warmup: boolean;
  excluded?: 'load' | 'state' | 'interrupted' | 'setup' | 'cleanup';
  observation: Observation;
};

function stats(values: (number | undefined)[]) {
  const a = values.filter((n): n is number => n !== undefined && Number.isFinite(n)).sort((x,y) => x-y);
  const n = a.length;
  return n ? { n, min: a[0], max: a[n-1], median: (a[Math.floor((n-1)/2)]! + a[Math.floor(n/2)]!) / 2 } : { n };
}

function report(rows: Attempt[]) {
  const pairs = [...Map.groupBy(rows, r => r.pair)].map(([pair, attempts]) => {
    const on = attempts.find(r => r.observation.record);
    const off = attempts.find(r => !r.observation.record);
    const issues = new Set<string>();
    if (attempts.length !== 2 || !on || !off || on.order === off.order) issues.add('invalid-pair');
    const runs = attempts.map(({ observation: o, warmup, order, excluded }) => {
      const analysis = analyze(o);
      if (warmup) issues.add('warmup');
      if (excluded) issues.add(excluded);
      if (!o.complete || !o.confirmed || o.failure || o.cleanup || o.record !== !!o.profile || o.profile?.active ||
          !Number.isFinite(o.conditionMs) || !Number.isFinite(o.windowMs) || o.conditionMs! < 0 ||
          o.windowMs! < o.conditionMs!) issues.add('invalid-run');
      return { order, warmup, excluded, record: o.record, conditionMs: o.conditionMs, windowMs: o.windowMs,
        startMs: o.startMs, stopMs: o.stopMs, confirmed: o.confirmed, actions: o.actions,
        xhr: o.xhr && network(o.xhr), failure: o.failure && failure(o.failure),
        cleanup: o.cleanup && failure(o.cleanup), analysis };
    });
    return { pair, runs, issues: [...issues], deltaMs: issues.size ? undefined :
      on!.observation.conditionMs! - off!.observation.conditionMs! };
  });
  const valid = pairs.filter(p => !p.issues.length);
  const runs = valid.flatMap(p => p.runs);
  const recorded = runs.filter(r => r.record);
  const timings = (record: boolean) => {
    const subset = runs.filter(r => r.record === record);
    return { conditionMs: stats(subset.map(r => r.conditionMs)), windowMs: stats(subset.map(r => r.windowMs)),
      requests: stats(subset.map(r => r.xhr?.complete ? r.xhr.count : undefined)) };
  };
  return { pairs, included: valid.length, excluded: pairs.length - valid.length,
    deltaMs: stats(valid.map(p => p.deltaMs)), on: timings(true), off: timings(false),
    commits: stats(recorded.map(r => r.analysis.react?.commits)),
    scanMs: stats(recorded.map(r => r.analysis.react?.scanMs)),
    inclusiveMs: stats(recorded.map(r => r.analysis.react?.inclusiveMs)),
    // Completeness of React attribution only. This does not establish causation.
    attributable: recorded.filter(r => r.analysis.react?.issues.length === 0).length,
    candidates: recorded.filter(r => r.analysis.verdict === 'candidate').length,
    undetermined: recorded.filter(r => r.analysis.verdict === 'undetermined').length };
}

export function summarize(attempts: readonly Attempt[]) {
  for (const a of attempts) {
    if (![a.condition, a.peer, a.variant, a.pair].every(count) || ![1, 2].includes(a.order) ||
        !['hosted', 'embedded'].includes(a.mode) || !['android', 'ios'].includes(a.platform) ||
        typeof a.warmup !== 'boolean' || (a.excluded !== undefined &&
          !['load', 'state', 'interrupted', 'setup', 'cleanup'].includes(a.excluded))) throw Error('Invalid attempt');
  }
  const groups = Map.groupBy(attempts, a => JSON.stringify([a.mode, a.platform, a.peer, a.condition, a.variant]));
  return [...groups.values()].map(rows => {
    const { mode, platform, peer, condition, variant } = rows[0]!;
    return { mode, platform, peer, condition, variant, ...report(rows) };
  });
}
export type SeriesReport = ReturnType<typeof summarize>;
