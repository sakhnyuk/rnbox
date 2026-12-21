import { isDeepStrictEqual as equal } from 'node:util';
import { z } from 'zod';
import { check } from '../sessions.mjs';
import { digest, identity, platforms, profiles, requests, token, versions } from './evidence.mjs';

const ms = z.number().nonnegative();
const memory = z.object({ main: z.int().positive().nullable(), injected: z.int().positive().nullable() }).strict();
const samples = z.object({
  conditions: token, ordinaryWindow: z.boolean(), coldMs: ms, warmMs: ms, startMs: ms,
  memoryKiB: z.object({ empty: memory, one: memory, two: memory, afterDestroy: memory }).strict(),
}).strict();
const evidenceFile = token.refine(name => name !== '.' && name !== '..');
const observed = z.object({
  hostRunId: token, key: digest, samples: samples.optional(),
  ordinary: evidenceFile.optional(), release: evidenceFile.optional(), plugin: evidenceFile.optional(),
}).strict();
const run = identity.extend({
  selected: z.enum(['managed', 'injected']).nullable(), reason: token, adapterVersion: token,
  stages: z.object({ doctor: z.boolean(), cold: z.boolean().optional(), warm: z.boolean().optional(),
    start: z.boolean().optional() }).strict(),
  issue: z.object({ stage: token, code: token }).optional(), expectedRejection: z.boolean().optional(),
  hostRunId: token.optional(), key: digest.optional(), modules: versions.optional(), device: token.optional(),
  hash: digest.optional(), versions: versions.optional(), main: z.boolean().optional(),
  live: z.object({ stage: token, error: token.optional(), limits: z.array(token),
    readyMs: z.array(ms).optional() }).optional(),
});

function status(row, notes) {
  const { stages, live } = row;
  if (!row.selected) {
    const rejected = stages.doctor === false && stages.cold === false && stages.start === false;
    return { status: rejected ? 'rejected' : 'unverified', failed: !row.expectedRejection };
  }
  if (row.issue || live?.error || Object.values(stages).includes(false)) {
    return { status: 'unverified', failed: true };
  }
  if (!stages.start || !stages.cold || !stages.warm || !live || live.stage !== 'complete') {
    return { status: 'unverified', failed: false };
  }
  check(row.key && row.device && row.hostRunId && row.hash && row.versions &&
    (row.requested === 'auto' || row.requested === row.selected), 'INCOMPLETE_RUN');
  const missing = [];
  if (row.profile === 'expo-plugin' && !notes?.plugin) missing.push('plugin');
  if (row.profile.startsWith('relay') && row.selected === 'injected') {
    if (!notes?.ordinary) missing.push('ordinary');
    if (!notes?.release) missing.push('release');
  }
  return { status: missing.length ? 'unverified' : live.limits.length ? 'limited' : 'verified',
    failed: false, missing };
}

function measurement(row, data) {
  const separate = row.platform === 'android' && row.selected === 'injected';
  check(!data.ordinaryWindow || separate, 'INVALID_WINDOW');
  const memoryKiB = {};
  for (const [phase, { main, injected }] of Object.entries(data.memoryKiB)) {
    check(separate ? injected && (!data.ordinaryWindow || main) : main && !injected, 'MISSING_PROCESS');
    memoryKiB[phase] = { main, injected, total: (main ?? 0) + (injected ?? 0) };
  }
  return { ...data, memoryKiB, metric: row.platform === 'android' ? 'pss' : 'rss',
    hostRunId: row.hostRunId, readyMs: row.live.readyMs };
}

export function matrix(reports, observations = []) {
  const rows = platforms.flatMap(platform => profiles.flatMap(profile =>
    requests.map(requested => ({ platform, profile, requested, status: 'unverified', runs: [] }))));
  const notes = z.array(observed).parse(observations);
  const seen = new Set();
  const comparisons = [];
  const keys = new Map();
  const groups = new Map();
  const cache = new Map();
  for (const raw of reports) {
    const item = run.parse(raw);
    const { hostRunId, platform, profile, requested, selected, key } = item;
    const row = rows.find(r => r.platform === platform && r.profile === profile && r.requested === requested);
    check(!hostRunId || !seen.has(hostRunId), 'DUPLICATE_RUN');
    if (hostRunId) seen.add(hostRunId);
    if (key) {
      const signature = { platform, selected, profile, main: item.main ?? false };
      check(!keys.has(key) || equal(keys.get(key), signature), 'KEY_REUSED');
      keys.set(key, signature);
      if (item.hash) {
        const input = JSON.stringify([platform, selected, item.adapterVersion, item.hash]);
        check(!cache.has(input) || cache.get(input) === key, 'KEY_CHANGED');
        cache.set(input, key);
      }
    }
    const note = notes.find(n => n.hostRunId === hostRunId);
    check(!note || note.key === key, 'WRONG_OBSERVATION');
    const result = status(item, note);
    row.runs.push({ ...item, ...result, ...(note && { evidence: note }) });
    const states = new Set(row.runs.map(r => r.status));
    row.status = states.size === 1 ? result.status : 'unverified';
    if (note?.samples) {
      check(item.live?.stage === 'complete' && !result.failed && profile === 'relay' && requested === selected,
        'INVALID_MEASUREMENT');
      const { conditions, ordinaryWindow } = note.samples;
      const groupId = JSON.stringify([platform, item.device, conditions, item.hash, item.adapterVersion]);
      if (!groups.has(groupId)) {
        const group = { platform, device: item.device, conditions, hash: item.hash,
          managed: [], injected: [], withOrdinaryWindow: [] };
        groups.set(groupId, group);
        comparisons.push(group);
      }
      const group = groups.get(groupId);
      group[ordinaryWindow ? 'withOrdinaryWindow' : selected].push(measurement(item, note.samples));
    }
  }
  check(notes.every(n => seen.has(n.hostRunId)) && new Set(notes.map(n => n.hostRunId)).size === notes.length,
    'UNKNOWN_OR_DUPLICATE_OBSERVATION');
  for (const group of comparisons) group.paired = !!(group.managed.length && group.injected.length);
  return { schemaVersion: 1, rows, comparisons, failed: rows.some(r => r.runs.some(item => item.failed)) };
}

export function markdown({ rows, comparisons }) {
  const lines = ['# Host compatibility', '', '| Platform | Project | Requested | Selected | Status | Details |',
    '|---|---|---|---|---|---|'];
  const unique = values => [...new Set(values.filter(Boolean))].join(', ') || '—';
  for (const row of rows) {
    const selected = unique(row.runs.map(item => item.selected));
    const details = unique(row.runs.flatMap(r => [r.reason, r.issue?.code, r.live?.error,
      ...(r.live?.limits ?? []), ...(r.missing ?? []), r.failed && 'failed']));
    lines.push(`| ${row.platform} | ${row.profile} | ${row.requested} | ${selected} | ${row.status} | ${details} |`);
  }
  for (const group of comparisons) {
    lines.push('', '## ' + [group.platform, group.device, group.conditions].join(' · '), '',
      group.paired ? 'Both modes are available.' : 'No comparable pair.', '',
      '| Mode | Build, ms | Cache, ms | Startup, ms | 0 / 1 / 2 / after destroy, KiB |',
      '|---|---:|---:|---:|---|');
    for (const mode of ['managed', 'injected', 'withOrdinaryWindow']) {
      for (const sample of group[mode]) {
        const totals = Object.values(sample.memoryKiB).map(s => s.total).join(' / ');
        lines.push(`| ${mode} | ${sample.coldMs} | ${sample.warmMs} | ${sample.startMs} | ${sample.metric} ${totals} |`);
      }
    }
  }
  return lines.join('\n') + '\n';
}
