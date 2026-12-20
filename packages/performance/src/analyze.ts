import { network, validate } from './input.js';
import { profileResult, type Profile } from '@rnbox/client';
import type { Observation } from './index.js';

type Component = NonNullable<NonNullable<Profile['samples']>[number]['components']>[number];
type Site = NonNullable<Profile['dispatches']>[number]['source'];
type Chain = { id: number; setter: Site; firstSeq: number; lastSeq: number };
const key = (s?: Site) => s && JSON.stringify([s.file, s.line, s.column]);

// A profile is also an offline input. Never echo producer error strings.
export function checkedProfile(value: Profile): Profile {
  const result = profileResult.safeParse(value);
  if (!result.success) throw Error('Invalid React profile');
  const p = result.data;
  if (p.reason) p.reason = p.timing ? 'Profile limited' : 'Timing unavailable';
  for (const item of p.top) {
    if (!/^[\w$.() -]+$/.test(item.name) || /[\0\r\n]/.test(item.source?.file ?? ''))
      throw Error('Invalid React metadata');
  }
  return p;
}

function inspect(p: Profile) {
  const issues = new Set<string>();
  const samples = p.samples ?? [];
  if (p.active) issues.add('active');
  if (!p.samples) issues.add('no-samples');
  if (!p.dispatches || p.dispatchDropped === undefined) issues.add('no-dispatch-coverage');
  if (p.dropped || p.omitted || p.dispatchDropped) issues.add('loss');
  if (p.samples && p.commits !== samples.length) issues.add('partial-window');
  if (p.commits && (p.firstSeq === undefined || p.lastSeq === undefined ||
      samples[0]?.seq !== p.firstSeq || samples.at(-1)?.seq !== p.lastSeq)) issues.add('bounds');

  const sites = new Map<string, { source: Site; calls: number }>();
  const between = new Map<number, Map<string, Site>>();
  const bySeq = new Map(samples.map(s => [s.seq, s.ms]));
  for (const d of p.dispatches ?? []) {
    const k = key(d.source)!;
    const site = sites.get(k) ?? { source: d.source, calls: 0 };
    site.calls++;
    sites.set(k, site);
    const from = bySeq.get(d.afterCommitSeq);
    const to = bySeq.get(d.afterCommitSeq + 1);
    if ((from !== undefined && d.ms < from) || (to !== undefined && d.ms > to)) {
      issues.add('dispatch-order');
      continue;
    }
    if (from === undefined || to === undefined) continue;
    const calls = between.get(d.afterCommitSeq) ?? new Map<string, Site>();
    calls.set(k, d.source);
    between.set(d.afterCommitSeq, calls);
  }

  const instances = new Map<number, Component & { renders: number; repeats: number }>();
  const groups = new Map<string, Omit<Component, 'id'> & { instances: Set<number>; commits: number; renders: number }>();
  const chains: Chain[] = [];
  const gaps: { after: number; before: number }[] = [];
  let previous = new Map<number, Map<string, Chain>>();
  for (const [i, sample] of samples.entries()) {
    const prior = samples[i - 1];
    if (prior && prior.seq + 1 !== sample.seq) {
      gaps.push({ after: prior.seq, before: sample.seq });
      issues.add('seq-gap');
    }
    if (!sample.components) issues.add('no-components');
    const current = new Map<number, Map<string, Chain>>();
    const seen = new Set<string>();
    for (const c of sample.components ?? []) {
      const instance = instances.get(c.id) ?? { ...c, renders: 0, repeats: 0 };
      if (instance.name !== c.name || key(instance.source) !== key(c.source)) issues.add('unstable-instance');
      instance.repeats = instance.renders++;
      instances.set(c.id, instance);
      const groupKey = JSON.stringify([c.name, key(c.source)]);
      const group = groups.get(groupKey) ?? {
        name: c.name, source: c.source, instances: new Set<number>(), commits: 0, renders: 0,
      };
      group.instances.add(c.id);
      group.renders++;
      if (!seen.has(groupKey)) group.commits++;
      seen.add(groupKey);
      groups.set(groupKey, group);

      // Adjacent renders bracket a dispatch, but do not identify its recipient.
      const links = new Map<string, Chain>();
      current.set(c.id, links);
      const prev = previous.get(c.id);
      if (!prev || prior?.seq !== sample.seq - 1) continue;
      for (const [site, setter] of between.get(prior.seq) ?? []) {
        const chain = prev.get(site) ?? { id: c.id, setter, firstSeq: prior.seq, lastSeq: prior.seq };
        chain.lastSeq = sample.seq;
        links.set(site, chain);
        if (chain.lastSeq - chain.firstSeq === 3) chains.push(chain);
      }
    }
    previous = current;
  }
  return {
    commits: p.commits, timing: p.timing, inclusiveMs: p.inclusiveMs, scanMs: p.scanMs, top: p.top,
    dropped: p.dropped, omitted: p.omitted, dispatchDropped: p.dispatchDropped, topOmitted: p.topOmitted,
    retained: p.samples?.length, gaps, issues: [...issues], chains,
    instances: p.samples && [...instances.values()],
    groups: p.samples && [...groups.values()].map(g => ({ ...g, instances: g.instances.size })),
    setters: p.dispatches && [...sites.values()],
  };
}

export function analyze(o: Observation) {
  validate(o);
  const react = o.profile && inspect(checkedProfile(o.profile));
  const reasons = react ? [...react.issues] : ['no-profile'];
  if (!o.record) reasons.push('control');
  if (!o.complete || !o.confirmed || o.failure || o.cleanup) reasons.push('incomplete');
  if (o.isolated !== true) reasons.push('unknown-inputs');
  if (o.actions !== 1) reasons.push(o.actions && o.actions > 1 ? 'repeated-actions' : 'unknown-trigger');
  if (!o.xhr || !network(o.xhr).complete) reasons.push('unknown-network');
  if (o.xhr?.count) reasons.push('xhr-activity');
  const verdict = reasons.length ? 'undetermined' : react?.chains.length ? 'candidate' : 'not-observed';
  return { react, reasons, verdict } as const;
}
export type Analysis = ReturnType<typeof analyze>;
