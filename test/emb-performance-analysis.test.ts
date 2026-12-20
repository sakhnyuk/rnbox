import assert from 'node:assert/strict';
import test from 'node:test';
import type { Profile } from '@rnbox/client';
import { analyze, summarize, type Attempt, type Observation } from '@rnbox/performance';
import { profileWindow } from './embedded-fixture.js';

const source = { file: 'ui/Row.tsx', line: 1, column: 1 };
function sequence(interval = 1, count = 5, id = 1, name = 'Row'): Profile {
  return { source: 'react', active: false, timing: false, reason: 'timing unavailable', commits: count,
    scanMs: 1, top: [], dropped: 0, omitted: 0, firstSeq: 7, lastSeq: 6 + count, dispatchDropped: 0,
    samples: Array.from({ length: count }, (_, i) => ({
      seq: i+7, ms: i*interval, components: [{ id, name, source }],
    })),
    dispatches: Array.from({ length: count-1 }, (_, i) => ({
      ms: i*interval, source: { ...source, line: 19 }, afterCommitSeq: i+7,
    })) };
}
function window(profile = sequence()): Observation {
  return { version: 1, record: true, profile, complete: true, confirmed: true, isolated: true, actions: 1,
    conditionMs: 5, windowMs: 100, xhr: { complete: true, count: 0, done: 0, dropped: 0, pending: 0 } };
}

test('a recurrent transition survives renaming, different rates, equal clock ticks and missing timing', () => {
  for (const interval of [0, 4, 117, 813]) for (const n of [4, 8, 19]) {
    const p = sequence(interval, n, 24, 'Polling');
    p.dispatches!.unshift({ ...p.dispatches![0]! });
    const result = analyze(window(p));
    assert.equal(result.verdict, 'candidate');
    assert.deepEqual(result.react?.chains, [{ id: 24, setter: { ...source, line: 19 }, firstSeq: 7, lastSeq: n+6 }]);
    assert.equal(result.react?.instances?.[0]?.repeats, n-1);
    assert.equal(result.react?.inclusiveMs, undefined);
    assert.equal(result.react?.setters?.[0]?.calls, n);
  }
});

test('fix, remounts, different setters and unpaired edge dispatches cannot form a chain', () => {
  const a = sequence(), b = sequence(), c = sequence(0);
  a.samples!.forEach((s,i) => s.components![0]!.id = i+1);
  b.dispatches!.forEach((d,i) => d.source.line += i);
  c.dispatches!.forEach((d,i) => d.afterCommitSeq = i ? c.lastSeq! : 6);
  for (const p of [sequence(10, 1), a, b, c]) assert.equal(analyze(window(p)).verdict, 'not-observed');
  assert.equal(analyze(window(a)).react?.groups?.[0]?.instances, 5);
});

test('same commits with XHR, ordinary input, mixed activity or unknown isolation are inconclusive', () => {
  for (const interval of [10, 150, 500]) {
    const o = window(sequence(interval));
    const xhr = { ...o.xhr!, count: 4, done: 4 };
    const { xhr: _, ...noNetwork } = o;
    for (const item of [noNetwork, { ...o, xhr }, { ...o, actions: 6 }, { ...o, actions: 2, xhr },
      { ...o, isolated: false }, { ...o, xhr: { ...o.xhr!, complete: false } }]) {
      const r = analyze(item);
      assert.equal(r.react?.chains.length, 1);
      assert.equal(r.verdict, 'undetermined');
    }
  }
});

test('losses, gaps, aggregate only, active and malformed windows', () => {
  const p = sequence();
  const gap = sequence();
  gap.samples!.splice(1,1);
  const missing = sequence();
  delete missing.samples![2]!.components;
  const aggregate = sequence();
  delete aggregate.samples;
  delete aggregate.dispatches;
  for (const profile of [gap, missing, aggregate, profileWindow(), { ...p, active: true }, { ...p, dropped: 1 },
    { ...p, omitted: 1 }, { ...p, dispatchDropped: 1 }, { ...p, firstSeq: 1 }]) {
    assert.equal(analyze(window(profile)).verdict, 'undetermined');
  }
  assert.equal(analyze(window(profileWindow())).react?.commits, 105);
  assert.deepEqual(analyze(window(gap)).react?.gaps, [{ after: 7, before: 9 }]);
  assert.equal(analyze(window({ ...p, timing: true, topOmitted: 12 })).verdict, 'candidate');
  assert.throws(() => analyze(window({ ...p, commits: 0 })), /Invalid React profile/);
});

test('paired summaries keep failed and warmup rows and separate targets, builds and platforms', () => {
  const attempt = (pair: number, record: boolean, ms: number): Attempt => ({
    platform: 'android', mode: 'embedded', peer: 1, condition: 1, variant: 2, pair, warmup: pair === 0,
    order: Boolean(pair % 2) === record ? 1 : 2,
    observation: record ? { ...window(), conditionMs: ms } :
      { version: 1, complete: true, confirmed: true, record, conditionMs: ms, windowMs: 100 },
  });
  const pair = (n:number, a:number, b:number) => [attempt(n,true,a), attempt(n,false,b)];
  const x = attempt(4, true, 9);
  const rows = summarize([...pair(0, 1, 1), ...pair(1, 8, 9), ...pair(2, 12, 3), ...pair(3, 4, 5),
    attempt(3, true, 1), x, { ...attempt(4,false,6), excluded: 'load' }, { ...x, mode: 'hosted' },
    { ...x, peer: 2 }, { ...x, platform: 'ios' }, { ...x, condition: 9 }]);
  assert.equal(rows.length, 5);
  assert.equal(rows[0]?.excluded, 3);
  assert.deepEqual(rows[0]?.deltaMs, { n: 2, min: -1, max: 9, median: 4 });
  assert.equal(rows[0]?.candidates, 2);
  assert.equal(rows[1]?.included, 0);
  assert.equal(summarize([...pair(1, 5, 4), ...pair(2, 7, 7), ...pair(3, 8, 5)])[0]?.deltaMs.median, 1);
});

test('producer error strings and arbitrary app data are never reflected', () => {
  const p = { ...sequence(), reason: 'FIXTURE_CANARY' };
  assert(!JSON.stringify(analyze(window(p))).includes('FIXTURE_CANARY'));
  assert.throws(() => analyze(window(Object.assign(p, { token: 'FIXTURE_CANARY' }))), /^Error: Invalid React profile$/);
});

test('import projects nested metadata and rejects impossible XHR counts', () => {
  const o = window();
  o.xhr!.done = 1;
  assert.equal(analyze(o).verdict, 'undetermined');
  Object.assign(o.xhr!, { raw: 'CANARY' });
  const failure = { stage: 'scenario', code: 'CANARY', outcome: 'unknown', nested: { value: 'CANARY' } } as const;
  o.failure = failure;
  o.cleanup = failure;
  const [report] = summarize([{ mode: 'hosted', platform: 'ios', peer: 1, condition: 1,
    variant: 1, pair: 1, order: 1, warmup: false, observation: o }]);
  assert(!JSON.stringify(report).includes('CANARY'));
  assert.equal(report!.pairs[0]!.runs[0]!.failure?.code, 'UNKNOWN');
  assert.equal(report!.pairs[0]!.runs[0]!.analysis.react?.inclusiveMs, undefined);
  assert.equal(report!.pairs[0]!.runs[0]!.analysis.react?.scanMs, 1);
});
