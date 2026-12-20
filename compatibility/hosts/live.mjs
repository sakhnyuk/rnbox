import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { check, failure, Sessions } from '../sessions.mjs';
import { probe } from '../scenario.mjs';
import { connected } from './evidence.mjs';
import { fixture } from './fixtures.mjs';

function value(tree, id) {
  const nodes = tree.nodes.filter(node => node.testID === id);
  check(nodes.length === 1, 'MISSING_OR_AMBIGUOUS_NODE', { id });
  return nodes[0].text;
}

async function inspectTools(api, slot, call, input, result) {
  const { react } = await call(slot, 'react', { testID: input });
  check(react.source === 'react' && react.components.length, 'NO_REACT_COMPONENT');
  // The local Relay API deliberately delays the initial response. Wait for
  // the first seed task, so another successful XHR cannot mask a failed API.
  await call(slot, 'wait', { testID: 'task-101' });
  const { network } = await call(slot, 'network', { mode: 'read' });
  check(network.source === 'xhr' && network.requests.some(r =>
    r.state === 'done' && r.method === 'GET' && r.status === 200), 'NO_RELAY_GET');
  const { timeoutMs, signal } = api.budget();
  const bad = await api.client.request({ op: 'press', target: slot.target, testID: 'lab-missing', timeoutMs }, signal);
  check(!bad.ok && bad.error?.code === 'NOT_FOUND' && bad.error.outcome === 'rejected' &&
    bad.error.diagnostics?.stage === 'lookup' && bad.error.diagnostics.matches === 0, 'NO_LOOKUP_DIAGNOSTICS');
  const diagnosis = await call(slot, 'diagnose');
  check(equal(diagnosis.address, slot.target) && diagnosis.connection === 'connected', 'WRONG_DIAGNOSIS');
  result.tools = { components: react.components.length, network: 'GET 200', diagnostic: 'NOT_FOUND' };
}

export async function exercise(api, options, result) {
  const { roots, refresh, profile, out, checkpoint = async () => {} } = options;
  const relay = profile.startsWith('relay');
  const prefix = relay ? 'injected-' : 'pg-';
  const nonce = randomBytes(4).toString('hex');
  const call = (slot, op, fields) => api.request({ op, target: slot.target, ...fields });
  const press = (slot, testID) => call(slot, 'press', { testID });
  const wait = async (slot, testID, text) =>
    (await call(slot, 'wait', { testID, ...(text !== undefined && { text }) })).tree;
  const stage = label => { result.stage = label; };
  const response = text => (relay ? (profile === 'relay-module' ? 'relay:' : 'stored:') : '') + text;
  async function open(slot, stored = 'empty') {
    if (relay) {
      await wait(slot, 'injected-storage', stored);
    } else {
      await wait(slot, 'pg-open-probe');
      await press(slot, 'pg-open-probe');
    }
    await wait(slot, prefix + 'count', '0');
    await wait(slot, prefix + 'revision', 'v1');
    slot.reads = slot.count = 0;
  }
  async function verify(slot, version = 'v1') {
    const { tree } = await call(slot, 'inspect');
    const read = id => value(tree, prefix + id);
    check(read('revision') === version && read('input') === slot.text && read('count') === String(slot.count) &&
      read(relay ? 'probe' : 'result') === response(slot.text), 'STATE_CHANGED');
    if (relay) check(read('storage') === slot.text, 'WRONG_STORAGE');
    else check(read('status') === 'done' && read('detail')?.trim(), 'MISSING_LOCALE');
  }
  async function run(slot, suffix) {
    slot.text = nonce + '-' + suffix;
    await call(slot, 'fill', { testID: prefix + 'input', text: slot.text });
    await wait(slot, prefix + 'input', slot.text);
    await press(slot, prefix + 'run');
    await wait(slot, prefix + 'count', String(++slot.count));
    await verify(slot);
  }
  async function neighbor(slot) {
    if (relay) {
      await press(slot, 'injected-read');
      await wait(slot, 'injected-reads', String(++slot.reads));
    }
    await verify(slot);
  }
  stage('create');
  await checkpoint('empty');
  result.readyMs = [];
  async function create(root) {
    const start = performance.now();
    const slot = await api.create(root);
    await open(slot);
    result.readyMs.push(Math.round(performance.now() - start));
    return slot;
  }
  const a = await create(roots[0]);
  await checkpoint('one');
  const b = await create(roots[1]);
  await checkpoint('two');
  stage('actions');
  await call(b, 'show', { switch: true });
  await run(b, 'B');
  if (relay) await call(a, 'profile', { mode: 'start' });
  await run(a, 'A');
  if (relay) {
    stage('tools');
    const { profile: stats } = await call(a, 'profile', { mode: 'stop' });
    check(stats.source === 'react' && !stats.active && stats.commits > 0, 'EMPTY_PROFILE');
    result.commits = stats.commits;
    if (!stats.timing) result.limits.push('profile-timing');
    if (stats.dropped || stats.omitted) result.limits.push('profile-partial');
    await inspectTools(api, a, call, 'injected-input', result);
  } else {
    await press(a, 'pg-animate');
    await wait(a, 'pg-animation', 'done');
  }
  await neighbor(b);
  stage('png');
  // The visible neighbour may still be animating its initial list load.
  if (relay) await wait(b, 'task-101');
  for (let attempt = 0; ; attempt++) {
    try {
      result.image = await api.screenshot(a.target, join(out, 'session.png'));
      break;
    } catch (error) {
      if (attempt >= 5 || error.details?.code !== 'WINDOW_BUSY' ||
          error.details.outcome !== 'rejected') throw error;
      const { window } = await api.list();
      if (window.uncertain || window.pinned || !equal(window.owner, b.target)) throw error;
      await delay(200, undefined, { signal: api.budget().signal });
    }
  }
  stage('hmr');
  await refresh(async () => {
    await wait(a, prefix + 'revision', 'v2');
    await verify(a, 'v2');
    await neighbor(b);
  });
  await wait(a, prefix + 'revision', 'v1');
  await verify(a);
  await neighbor(b);
  stage('reset');
  await api.reset(a);
  await open(a, a.text);
  await run(a, 'reset');
  await neighbor(b);
  stage('destroy');
  await api.destroy(a);
  await neighbor(b);
  await checkpoint('afterDestroy');
  const c = await create(roots[0]);
  check(c.target.sessionId !== a.target.sessionId, 'REUSED_SESSION');
  await run(c, 'new');
  await neighbor(b);
  await run(b, 'live');
  stage('navigation');
  await call(b, 'hide');
  check(!(await api.list()).window.owner, 'WINDOW_STILL_OWNED');
  await call(b, 'show', { switch: true });
  if (relay) {
    stage('open-settings');
    await press(b, 'settings');
    await wait(b, 'theme-system');
    stage('close-settings');
    // UIKit can mount the sheet before its controls accept a hit.
    for (let attempt = 0; ; attempt++) {
      try {
        await press(b, 'close-settings');
        break;
      } catch (error) {
        if (options.platform !== 'ios' || attempt >= 10 || error.details?.code !== 'UNSUPPORTED' ||
            error.details.outcome !== 'rejected') throw error;
        await delay(120, undefined, { signal: api.budget().signal });
      }
    }
    await call(b, 'wait', { testID: 'theme-system', absent: true });
    await neighbor(b);
  } else {
    await press(b, 'pg-back');
    await wait(b, 'pg-open-probe');
  }
  await verify(c);
  stage('complete');
}

export async function live(client, row, options, signal) {
  const api = new Sessions(client, options.timeoutMs, signal);
  const result = { stage: 'attach', limits: [] };
  try {
    await api.attach(row, options.roots, row);
    connected(row, await api.list());
    if (options.spec) {
      result.cases = [];
      for (const scenario of options.spec.cases) {
        result.stage = scenario.id;
        const item = await probe(api, options, scenario);
        result.cases.push({ id: item.id, stage: item.stage, elapsedMs: item.elapsedMs });
        check(!item.error && !item.cleanup.length, 'PLAYGROUND_CASE_FAILED');
        if (item.stage === 'physical-input-required' || scenario.evidence === 'visual') result.limits.push(item.id);
        else check(item.lifecycle && item.hidden && item.hmr, 'INCOMPLETE_CASE');
        if (item.sharedData || item.persisted) {
          check(item.id === 'mmkv', 'STORAGE_LEAK');
          result.limits.push('mmkv-shared');
        }
      }
      result.stage = 'complete';
    } else await exercise(api, { ...options, platform: row.platform }, result);
  } catch (error) {
    result.error = failure(error).code;
  } finally {
    const cleanup = await api.cleanup();
    if (cleanup.length) result.error = 'CLEANUP_FAILED';
    for (const root of options.roots) fixture(root, row.profile);
  }
  return result;
}
