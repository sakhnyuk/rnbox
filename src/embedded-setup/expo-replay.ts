import { rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { EMBEDDED_VERSION } from '@rnbox/client/embedded';
import { readConnection } from '../app/registry.js';
import type { Platform } from '../protocol.js';
import type { NativeChanges, Observations } from './contracts.js';
import { analyzeFiles } from './doctor.js';
import { planEmbedded } from './plan.js';
import { Files } from './project.js';
import { check, describeFiles, expoIdentity, expoProject, expoState, fingerprint, hash, inspectFile, protectedFile,
  secretFile, sourceRoot, subtract, type Entry, type Journal } from './changes.js';
import { checkEmbeddedSkill } from './meta.js';
import { create, privatePath, protect, prune, replace, Store } from './storage.js';

const nativeFile = (state: Journal, path: string) => path.startsWith(state.installation.platform + '/');

// Re-run discovery against the uninstrumented view, without temporarily
// rewriting the project or trusting configuration supplied by the plugin.
class OriginalFiles extends Files {
  constructor(root: string, readonly owned: Map<string, Entry>) { super(root); }
  override read(path: string) {
    const item = this.owned.get(path);
    const current = super.read(path);
    return item ? subtract(current, item) : current;
  }
  override exists(path: string) {
    return this.owned.get(path)?.before !== null && super.exists(path);
  }
}

function unchanged(root: string, item: Entry, expected: string | null = item.after) {
  const current = inspectFile(root, item.path);
  check(current ? current.mode === item.mode && hash(current.text) === expected : expected === null, item.path);
}

function discover(store: Store, state: Journal, fresh: boolean, removing = false) {
  const { root } = store;
  const { expo, installation } = state;
  check(expo && state.sourceRoot === sourceRoot);
  const owned = new Map<string, Entry>();
  for (const item of state.files) {
    if (fresh && nativeFile(state, item.path)) continue;
    const pendingProject = expo.generation === null && item.path.endsWith('.xcodeproj/project.pbxproj');
    if (!pendingProject && !(removing && item.before !== null)) unchanged(root, item);
    if (protectedFile(item.path, installation.policy)) protect(root, item.path, true);
    checkEmbeddedSkill(store, state, item);
    owned.set(item.path, item);
  }
  const files = new OriginalFiles(root, owned);
  const { adapter } = planEmbedded(analyzeFiles(files, { project: root }), state.request);
  check(adapter && isDeepStrictEqual(adapter.policy, installation.policy));
  const native = adapter.native;
  check('expo' in native && expoIdentity(native) === expo.identity && expoProject(root, adapter) === expo.project);
  return { adapter, native, files };
}

const writer = (platform: Platform) =>
  import(new URL('../../../experiments/embedded/' + platform + '/index.mjs', import.meta.url).href);

// The finalized mod precedes Pods installation and Expo's Swift package setup.
// Accept a rewritten project only after rechecking the exact insertions and
// their semantic effect on the final target, configurations and source phase.
export async function verifyExpo(store: Store, state: Journal, mode: 'verify' | 'prebuild' | 'doctor' | 'remove' = 'verify') {
  const { expo } = state;
  if (!expo) return;
  check(expo.replaying === null);
  const { native, files } = discover(store, state, false, mode === 'remove');
  const generation = fingerprint(store.root, native.inputs);
  if (native.platform === 'ios') {
    const path = native.project + '/project.pbxproj';
    const item = files.owned.get(path);
    const current = inspectFile(store.root, path);
    check(item && current, path);
    const before = files.read(path);
    (await writer('ios')).checkExpoProject(before, current.text, native);
    const ready = native.manager === 'swiftpm' ? native.resolution === 'resolved' : native.pods === 'installed';
    check(ready || mode !== 'verify');
    // Both CocoaPods and Expo SwiftPM rewrite the generated project as
    // owner-only. Adopt that tightening once, after validating final linkage.
    const finalized = expo.generation === null && ready;
    check(current.mode === item.mode || (finalized && item.mode === 0o644 && current.mode === 0o600), path);
    if (finalized && (mode === 'verify' || mode === 'remove')) {
      item.mode = current.mode;
      item.before = hash(before);
      item.after = hash(current.text);
      expo.generation = generation;
      if (mode === 'verify') store.save(state);
    }
  }
  check(expo.generation === null || generation === expo.generation);
  return files;
}

export async function installedExpoReport(root: string, observations: Observations) {
  const store = new Store(root);
  return store.exclusive(async state => {
    check(state?.expo && state.phase === 'installed');
    store.registration(state);
    const files = await verifyExpo(store, state, 'doctor');
    check(files);
    return analyzeFiles(files, { project: root }, observations);
  }, { preview: true });
}

// A crash can leave at most the journaled prefix. Restore that prefix only
// when every native path still matches the recorded before or after bytes.
function recover(store: Store, state: Journal) {
  const count = state.expo?.replaying;
  if (count == null) return;
  const native = state.files.filter(item => nativeFile(state, item.path));
  check(count <= native.length);
  const written: Entry[] = [];
  for (const [index, item] of native.entries()) {
    const current = inspectFile(store.root, item.path);
    if (index < count && current && hash(current.text) === item.after && current.mode === item.mode) written.push(item);
    else unchanged(store.root, item, item.before);
  }
  for (const item of written.reverse()) {
    const file = join(store.root, item.path);
    const recheck = () => unchanged(store.root, item);
    if (item.before === null) {
      recheck();
      unlinkSync(file);
    } else {
      const original = subtract(new Files(store.root).read(item.path), item);
      check(hash(original) === item.before);
      replace(file, original, item.mode, recheck);
    }
  }
  prune(store.root, state.directories.filter(dir => nativeFile(state, dir.path)));
}

export function clearReplayStage(store: Store, state: Journal) {
  if (state.expo?.replaying == null) return;
  const stage = store.stage(state) + '.dir';
  if (privatePath(stage)) rmdirSync(stage);
}

export async function replayExpoNative(root: string, platform: Platform) {
  const store = new Store(root);
  await store.exclusive(async state => {
    check(state?.expo && state.phase === 'installed' && state.installation.platform === platform);
    await replayNative(store, state);
  });
}

// Projects without the prebuild plugin replay from the next setup command. Act
// only when every generated file is gone, which a user edit does not cause.
export async function restoreRegenerated(store: Store, state: Journal) {
  if (!state.expo?.manualReplay || state.phase !== 'installed') return false;
  const created = state.files.filter(item => nativeFile(state, item.path) && item.before === null);
  if (state.expo.replaying === null && created.some(item => inspectFile(store.root, item.path))) return false;
  await replayNative(store, state);
  return true;
}

async function replayNative(store: Store, state: Journal) {
  const { root } = store;
  const { platform } = state.installation;
  check(state.expo);
  clearReplayStage(store, state);
  store.registration(state);
  recover(store, state);
  const previous = state.files.filter(item => nativeFile(state, item.path));
  if (previous.some(item => item.before === null && inspectFile(root, item.path))) {
    await verifyExpo(store, state, 'prebuild');
    return;
  }
  const { adapter } = discover(store, state, true);
  const installation = state.installation;
  const connection = readConnection(installation.installationId, store.home);
  const nativeChanges: NativeChanges = (await writer(platform)).nativeChanges;
  const changes = await nativeChanges({ project: root, adapter, installation, connection });
  const next = expoState(root, adapter, changes);
  check(next.identity === state.expo.identity && next.project === state.expo.project);
  const { files, directories } = describeFiles(root, changes, { version: EMBEDDED_VERSION, installation, connection });
  check(isDeepStrictEqual(files.map(f => f.path).sort(), previous.map(f => f.path).sort()));
  for (const item of files) if (secretFile(item.path)) {
    check(previous.find(old => old.path === item.path)?.after === item.after, item.path);
    protect(root, item.path, true);
  }

  state.files = [...state.files.filter(item => !nativeFile(state, item.path)), ...files];
  state.directories = state.directories.filter(dir => !nativeFile(state, dir.path));
  state.expo = { ...next, generation: platform === 'ios' ? null : next.generation, replaying: 0 };
  store.save(state);
  for (const path of directories) store.publishDirectory(state, path);
  for (const [i, item] of files.entries()) {
    const recheck = () => unchanged(root, item, item.before);
    recheck();
    state.expo.replaying = i + 1;
    store.save(state);
    if (secretFile(item.path)) protect(root, item.path, true);
    const file = join(root, item.path);
    const { after } = changes[i]!;
    if (item.before === null) {
      recheck();
      create(file, after);
    } else replace(file, after, item.mode, recheck);
    unchanged(root, item);
  }
  state.expo.replaying = null;
  await verifyExpo(store, state, 'prebuild');
  store.save(state);
}
