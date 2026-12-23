import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { EMBEDDED_VERSION } from '@rnbox/client/embedded';
import { AppError } from '@rnbox/client';
import { publicPolicy, readNetwork } from './network.js';
import { connect } from '../app/index.js';
import { forgetEmbeddedState, installations } from '../app/registry.js';
import { withListenerStopped } from '../embedded-cli/index.js';
import { traceGrants, type Observations, type PlanRequest } from './contracts.js';
import { clearReplayStage, restoreRegenerated, verifyExpo } from './expo-replay.js';
import { analyzeEmbedded } from './doctor.js';
import { planEmbedded } from './plan.js';
import { check, exists, hash, inspectFile, journal, overlap, prepare, protectedFile, setupConfig, SetupError, skill, sourceRoot, subtract,
  type Entry, type Journal } from './changes.js';
import { checkEmbeddedSkill, publishEmbeddedSkill, releaseEmbeddedStage, standaloneState } from './meta.js';
import { create, protect, prune, replace, Store } from './storage.js';

interface Apply {
  request: PlanRequest;
  networkFile: string | undefined;
  port: number;
  digest: string;
  device: string | undefined;
}

function matches(root: string, item: Entry, expected: string | null) {
  const current = inspectFile(root, item.path);
  check(current ? current.mode === item.mode && hash(current.text) === expected : expected === null, item.path);
}

async function installed(store: Store, state: Journal) {
  store.registration(state);
  await verifyExpo(store, state);
  for (const item of state.files) {
    matches(store.root, item, item.after);
    checkEmbeddedSkill(store, state, item);
    if (protectedFile(item.path, state.installation.policy)) protect(store.root, item.path, true);
  }
  if (state.phase === 'applying') {
    state.phase = 'installed';
    store.save(state);
  }
}

function inverse(store: Store, state: Journal, item: Entry) {
  const current = inspectFile(store.root, item.path);
  const value = current ? hash(current.text) : null;
  if (state.expo?.replaying != null && item.path.startsWith(state.installation.platform + '/')) {
    const native = state.files.filter(file => file.path.startsWith(state.installation.platform + '/'));
    if (native.indexOf(item) >= state.expo.replaying || value === item.before) return;
  }
  if (value === state.restored[item.path] || (state.phase === 'applying' && value === item.before)) return;
  check(current && current.mode === item.mode, item.path);
  checkEmbeddedSkill(store, state, item);
  if (item.before === null && value === item.after) return { next: null, value };
  check(item.insertions.length > 0, item.path);
  const next = subtract(current.text, item);
  if (value === item.after) check(hash(next) === item.before, item.path);
  return { next, value };
}

function revert(store: Store, state: Journal) {
  store.available(state.installation.installationId);
  const stage = store.stage(state);
  store.checkRecord(state, stage, false);
  const items = state.files.slice(0, state.pending).reverse();
  let pending = false;
  for (const item of items) {
    if (item.path === skill) continue;
    if (inverse(store, state, item)) pending = true;
  }
  // A partial stage is valid only before the first edit or after undo.
  if (pending) store.checkRecord(state, stage, true);
  releaseEmbeddedStage(store, state);
  for (const item of items) if (item.path === skill) inverse(store, state, item);
  if (state.phase === 'removing') forgetEmbeddedState(store.home, store.root, state.installation.installationId);

  // Record each inverse before writing, including unrelated surrounding edits.
  for (const item of items) {
    const change = inverse(store, state, item);
    if (!change) continue;
    const file = join(store.root, item.path);
    const { next, value } = change;
    state.restored[item.path] = next === null ? null : hash(next);
    store.save(state);
    const recheck = () => matches(store.root, item, value);
    if (next === null) {
      recheck();
      checkEmbeddedSkill(store, state, item);
      unlinkSync(file);
    } else replace(file, next, item.mode, recheck);
  }
  prune(store.root, state.directories);
  store.discard(state);
}

function finishRemoval(store: Store, state: Journal) {
  // No new bind/start can succeed once lookup fails, even after a crash.
  check(!exists(store.record(state)));
  revert(store, state);
}

function summary(state: Journal, changed: boolean) {
  const { installationId: targetId, platform, policy } = state.installation;
  return { targetId, platform, ...publicPolicy(policy), port: state.port, digest: state.digest, changed };
}

export function apply(root: string, options: Apply, observations: Observations) {
  const store = new Store(root);
  return store.exclusive(async prior => {
    const { request, port, device, digest } = options;
    if (prior) {
      if (prior.phase === 'removing')
        throw new SetupError('REMOVAL_PENDING', 'Finish embedded remove --target ' + prior.installation.installationId);
      if (prior.digest !== digest || prior.port !== port || prior.device !== device ||
          !isDeepStrictEqual(prior.request, request)) overlap();
      if (prior.phase === 'installed' || exists(store.record(prior))) {
        const restored = await restoreRegenerated(store, prior);
        await installed(store, prior);
        return summary(prior, restored);
      }
      revert(store, prior);
    }
    if (exists(join(root, '.rnbox/embedded'))) overlap();
    store.available();
    const devices = device ? { [request.platform]: device } : {};
    const plan = planEmbedded(await analyzeEmbedded({ project: root, devices }, observations), request);
    if (!plan.adapter) throw new SetupError('BLOCKED', 'Check embedded doctor and rerun plan.');
    const secret = () => randomBytes(32).toString('hex');
    const input = setupConfig.parse({ version: EMBEDDED_VERSION,
      installation: { version: EMBEDDED_VERSION, installationId: randomUUID(), projectRoot: root,
        platform: request.platform, policy: plan.adapter.policy },
      connection: { token: secret(), serverToken: secret(), port },
    });
    const { changes, files, directories, digest: actual, expo } = await prepare(root, plan, port, device, input, standaloneState(store)?.identity);
    if (actual !== digest) throw new SetupError('PLAN_CHANGED', 'Inputs changed. Review the new plan before applying it.');
    for (const item of files) {
      matches(root, item, item.before);
      if (protectedFile(item.path, input.installation.policy)) protect(root, item.path, false);
    }
    if (options.networkFile && readNetwork(options.networkFile).networkSource !== request.networkSource)
      throw new SetupError('PLAN_CHANGED', 'The profile changed. Review the new plan before applying it.');
    const credentials = JSON.stringify(input.connection);
    const state = journal.parse({ version: 1, phase: 'applying', sourceRoot, installation: input.installation,
      request, port, device, files, digest, expo, directories: [], pending: 0, restored: {}, connectionHash: hash(credentials) });
    const stage = store.stage(state);
    store.available(state.installation.installationId);
    check(!exists(stage) && !exists(stage + '.dir') && !exists(stage + '.skill') && !exists(stage + '.skill-stage') &&
      !exists(store.record(state)));
    store.save(state);
    try {
      mkdirSync(stage, { mode: 0o700 });
      create(join(stage, 'installation.json'), JSON.stringify(input.installation));
      create(join(stage, 'connection.json'), credentials);
      for (const path of directories) store.publishDirectory(state, path);
      for (const [i, item] of files.entries()) {
        const { after } = changes[i]!;
        const file = join(root, item.path);
        const recheck = () => matches(root, item, item.before);
        if (protectedFile(item.path, input.installation.policy)) protect(root, item.path, true);
        recheck();
        state.pending = i + 1;
        store.save(state);
        if (item.before === null) {
          recheck();
          if (item.path === skill) publishEmbeddedSkill(store, state, after);
          else create(file, after);
        } else replace(file, after, item.mode, recheck);
        matches(root, item, item.after);
      }
      for (const item of files) matches(root, item, item.after);
      // Validate the reconstructed project before making a new installation visible.
      if (expo) await verifyExpo(store, state);
      store.publish(state);
      await installed(store, state);
      return summary(state, true);
    } catch (error) {
      if (!exists(store.record(state))) revert(store, state);
      throw error;
    }
  });
}

export function remove(root: string, target: string) {
  const store = new Store(root);
  return store.exclusive(async state => {
    if (!state && !installations(store.home).some(i => i.installationId === target) && !exists(join(root, '.rnbox/embedded')))
      return { removed: false };
    if (!state || state.installation.installationId !== target) throw new AppError('STALE_TARGET');
    if (!exists(store.record(state))) {
      if (state.phase === 'applying') revert(store, state);
      else if (state.phase === 'removing') finishRemoval(store, state);
      else throw new AppError('MISSING_STATE');
    } else {
      await restoreRegenerated(store, state);
      clearReplayStage(store, state);
      store.registration(state);
      if (state.expo?.generation === null && state.expo.replaying === null)
        await verifyExpo(store, state, 'remove');
      for (const item of state.files) inverse(store, state, item);
      await withListenerStopped(state.installation, () => {
        store.registration(state);
        for (const item of state.files) inverse(store, state, item);
        state.phase = 'removing';
        store.save(state);
        check(!exists(store.stage(state)));
        renameSync(store.record(state), store.stage(state));
        finishRemoval(store, state);
      });
    }
    return { removed: true };
  });
}

export function verify(root: string, target: string) {
  const store = new Store(root);
  return store.exclusive(async state => {
    if (!state || state.installation.installationId !== target || state.phase === 'removing')
      throw new AppError('STALE_TARGET');
    await installed(store, state);
    const app = await connect({ project: root, targetId: target });
    try {
      const status = await app.status();
      if (status.mode !== 'embedded' || status.targetId !== target || status.platform !== state.installation.platform)
        throw new AppError('STALE_TARGET');
      const policy = state.installation.policy;
      const unavailable: string[] = policy.capabilities.filter(op => !status.capabilities[op]);
      if (policy.networkInspector && status.networkInspector?.policy !== policy.networkInspector.name)
        unavailable.push('networkInspector');
      if (policy.networkInspector) {
        const grants = traceGrants(policy);
        for (const name of ['correlation', 'transport'] as const) {
          if (grants[name].routes && !status.networkInspector?.extensions?.[name]?.ready) unavailable.push('networkInspector.' + name);
        }
      }
      return { filesVerified: true, status, unavailable, ready: !unavailable.length && policy.testData === status.testData };
    } finally { await app.close(); }
  });
}
