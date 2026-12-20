import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as equal } from 'node:util';
import { connected } from '../hosts/evidence.mjs';
import { check, failure, Sessions } from '../sessions.mjs';

const required = ['asyncStorage'];
const unavailable = ['mmkv', 'files', 'cookies', 'network'];

async function requireRefusal(api, slot, root, resource, report) {
  const op = slot ? 'reset' : 'create';
  const attempt = { op, resource, status: 'failed' };
  report.controls.push(attempt);
  const before = await api.list();
  const pending = slot ?? { name: 'negative-' + randomUUID(), project: root };
  pending.pending = op;
  api.owned.add(pending);
  const { timeoutMs, signal } = api.budget();
  const reply = await api.client.request({ op, timeoutMs, requireIsolated: [...required, resource],
    ...(slot ? { target: slot.target } : { project: root, name: pending.name }) }, signal);
  check(!reply.ok, 'UNEXPECTED_ADMISSION');
  const after = await api.list();
  // A new IPC connection must see exactly the same sessions and requirements.
  const stable = list => list.sessions.map(({ hostRunId, sessionId, generation, name, project, metroPid, requireIsolated }) =>
    ({ hostRunId, sessionId, generation, name, project, metroPid, requireIsolated }));
  check(equal(stable(before), stable(after)), 'REFUSAL_CHANGED_SESSIONS');
  if (!slot) api.owned.delete(pending);
  pending.pending = undefined;
  check(reply.op === op && reply.hostRunId === api.host.hostRunId && reply.error?.code === 'UNSUPPORTED' &&
    reply.error.outcome === 'rejected' && equal(reply.error.resources, { [resource]: report.resources[resource] }) &&
    (!slot || (reply.sessionId === slot.target.sessionId && reply.generation === slot.target.generation)), 'WRONG_REFUSAL');
  attempt.status = 'rejected';
}

async function act(api, slot, op, testID, text) {
  for (let n = 0; ; n++) {
    try {
      return await api.request({ op, testID, target: slot.target, ...(text !== undefined && { text }) });
    } catch (error) {
      if (op === 'wait' || n >= 4 || error.details?.code !== 'STALE_REF' || error.details.outcome !== 'rejected') throw error;
      await delay(50 * 2 ** n, undefined, { signal: api.budget().signal });
    }
  }
}

async function configure(api, slot, port, number) {
  const input = port + '.' + number;
  await act(api, slot, 'fill', 'lab-input', input);
  await act(api, slot, 'wait', 'lab-config', input);
}

async function operate(api, slot, action) {
  await act(api, slot, 'press', 'lab-' + action);
  const { tree } = await act(api, slot, 'wait', 'lab-count', String(++slot.count));
  const result = tree.nodes.filter(node => node.testID === 'lab-result');
  check(result.length === 1, 'NO_RESULT');
  return JSON.parse(result[0].text);
}

function declaration(profile) {
  return { asyncStorage: 'isolated', mmkv: profile.startsWith('relay') ? 'unsupported' : 'shared',
    files: 'shared', cookies: 'shared', network: 'shared' };
}

function probes(profile) {
  return ['asyncStorage', ...(!profile.startsWith('relay') ? ['mmkv', 'defaultMMKV'] : []),
    ...(profile === 'relay-module' ? ['files'] : []), 'cookies', 'network'];
}

// Only record labels generated in this run. A missing cache hit is inconclusive.
// Storage reads from another writer and cached responses are independent evidence.
function observe(report, step, values, writers, cache, before, after, previous) {
  const { slot, action, expected } = step;
  const firstRead = step.stage === 'initial' || step.stage === 'create';
  step.observed = {};
  step.cacheRequests = after.hits - before.hits;
  step.cookieReads = after.reads - before.reads;
  for (const key of probes(report.profile)) {
    const value = values?.[key];
    const summary = report.probes[key];
    const network = key === 'network';
    const owners = network ? cache : writers;
    if (network && step.cacheRequests === 1 && value === 'v' + after.hits) owners.set(value, slot);
    const known = owners.has(value);
    const other = known && owners.get(value) !== slot;
    // Label only the bounded synthetic markers from this exact seed run.
    // An older value remains a failed restart check.
    const stale = step.stage === 'restart' && !network && !known && typeof value === 'string' &&
      /^v[1-9]\d{0,8}$/.test(value) && Number(value.slice(1)) < previous.writes;
    if (stale) (step.stale ??= []).push(key);
    step.observed[key] = known || stale || value === null ? value : value === 'error' ? 'error' : 'unexpected';
    if (other) {
      summary.crossReads++;
      (step.crossReads ??= []).push(key);
    }
    const invalid = network
      ? !known || ![0, 1].includes(step.cacheRequests) || (step.cacheRequests === 1 && value !== 'v' + after.hits)
      : (!known && value !== null) || (key === 'cookies' && step.cookieReads !== 1)
        || ((firstRead || key === 'asyncStorage' || action !== 'read' || step.ownReread) && value !== expected);
    if (step.stage === 'restart') {
      summary.restart = stale ? 'stale' : invalid ? 'unexpected'
        : network ? (step.cacheRequests === 0 ? 'hit' : 'miss')
        : value === null ? 'empty' : 'retained';
    }
    if (invalid) {
      summary.status = 'failed';
      (step.failures ??= []).push(key);
      report.failed = true;
    } else if (summary.status !== 'failed') {
      summary.status = summary.crossReads ? 'cross-read' : network ? 'unverified' : 'observed';
    }
  }
  report.steps.push(step);
}

async function exercise(api, options, report) {
  const { roots, previous, http } = options;
  const state = await api.list();
  connected({ ...report, stages: { start: true }, selected: report.host }, state);
  const expected = declaration(report.profile);
  // Keep the failing declaration visible without retaining arbitrary host fields.
  report.resources = Object.fromEntries(Object.keys(expected).map(key => {
    const value = state.host.resources?.[key];
    return [key, ['isolated', 'shared', 'unsupported', 'unknown'].includes(value) ? value : 'missing'];
  }));
  check(equal(state.host.resources, expected) &&
    Object.entries(expected).every(([key, value]) => (value === 'shared') === state.host.sharedResources.includes(key)),
    'DECLARATION_MISMATCH');
  const active = [];
  const writers = new Map();
  const cache = new Map();
  const firstName = 'lab-' + randomUUID();
  let serial = 0;
  let actor = 0;
  async function verify() {
    const { sessions } = await api.list();
    check(sessions.length === active.length && active.every(slot => sessions.some(s =>
      s.sessionId === slot.target.sessionId && s.generation === slot.target.generation &&
      s.project === slot.project && s.name === slot.name && equal(s.requireIsolated, required))), 'SESSION_MISMATCH');
  }
  async function open(slot) {
    slot.count = 0;
    await act(api, slot, 'wait', 'lab-id', report.nonce);
    await act(api, slot, 'wait', 'lab-count', '0');
    await configure(api, slot, http.port, 0);
  }
  async function create(index) {
    const slot = await api.create(roots[index], index === 0 ? firstName : undefined, required);
    slot.actor = ++actor;
    slot.expected = null;
    active.splice(index, 0, slot);
    await verify();
    await open(slot);
  }
  async function apply(slot, action = 'read', ownReread = false) {
    if (action === 'write') {
      await configure(api, slot, http.port, ++serial);
      slot.expected = 'v' + serial;
      writers.set(slot.expected, slot.actor);
    } else if (action === 'clear') slot.expected = null;
    const before = { ...http.counters };
    const values = await operate(api, slot, action);
    observe(report, { stage: report.stage, slot: slot.actor, generation: slot.target.generation, action,
      expected: slot.expected, ...(ownReread && { ownReread }) }, values, writers, cache, before, http.counters, previous);
  }
  async function readAll(stage, writer) {
    report.stage = stage;
    for (const slot of active) await apply(slot, 'read', slot === writer);
  }
  if (previous) {
    // A previous process is never considered a live neighbour.
    writers.set(previous.seed, 1);
    for (let i = 1; i <= previous.hits; i++) cache.set('v' + i, 1);
    report.stage = 'restart';
    await create(0);
    await apply(active[0]);
    report.stage = 'cleanup';
    await apply(active[0], 'clear');
    return;
  }
  report.stage = 'create';
  await create(0);
  await apply(active[0]);
  for (const key of unavailable) await requireRefusal(api, null, roots[1], key, report);
  for (let i = 1; i < roots.length; i++) await create(i);
  await readAll('initial');
  check(!report.failed, 'INVALID_BASELINE');
  for (const slot of active) {
    report.stage = 'write';
    await apply(slot, 'write');
    await readAll('reread', slot);
  }
  report.stage = 'refusal';
  for (const key of unavailable) await requireRefusal(api, active[0], null, key, report);
  await readAll('after-refusal');
  report.stage = 'reset';
  await api.reset(active[0]);
  await verify();
  await open(active[0]);
  await readAll('after-reset');
  report.stage = 'reverse-write';
  await apply(active[0], 'write');
  await readAll('reverse-write', active[0]);
  report.stage = 'clear';
  await apply(active[0], 'clear');
  await readAll('after-clear', active[0]);
  report.stage = 'before-destroy';
  await apply(active[0], 'write');
  report.stage = 'destroy';
  const old = active.shift();
  await api.destroy(old);
  await verify();
  await readAll('after-destroy');
  await create(0);
  check(active[0].target.sessionId !== old.target.sessionId, 'REUSED_SESSION');
  await readAll('recreate');
  report.stage = options.seed ? 'seed' : 'cleanup';
  for (const slot of active) await apply(slot, 'clear');
  if (options.seed) {
    await apply(active[0], 'write');
    report.seed = active[0].expected;
  }
}

export async function live(client, options, signal) {
  const api = new Sessions(client, options.timeoutMs, signal);
  const { identity, http, previous } = options;
  const report = { ...identity, phase: previous ? 'restart' : 'run', port: http.port,
    stage: 'attach', failed: false, controls: [], steps: [], probes: {},
    limits: ['mmkv-custom-path-unverified', 'mmkv-listeners-unverified', 'mmkv-remove-key-only',
      'mmkv-delete-with-live-handle-unsafe'] };
  for (const key of ['asyncStorage', 'mmkv', 'defaultMMKV', 'files', 'cookies', 'network']) {
    report.probes[key] = { status: 'unverified', crossReads: 0 };
  }
  try {
    await api.attach(identity, options.roots, identity);
    await exercise(api, options, report);
    report.stage = 'complete';
  } catch (error) {
    report.error = failure(error).code;
    report.failed = true;
  } finally {
    report.hits = http.counters.hits;
    report.cleanup = (await api.cleanup()).map(item => item.code);
    if (report.resources && !report.cleanup.length) {
      try {
        check(!(await api.list(true)).sessions.length, 'SESSIONS_REMAIN');
      } catch (error) {
        report.cleanup.push(failure(error).code);
      }
    }
    if (report.cleanup.length) report.failed = true;
  }
  return report;
}
