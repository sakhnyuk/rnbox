import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { installations } from '../app/registry.js';
import { check, exists, hash, inspectFile, SetupError, skill, sourceRoot, type Entry, type Journal } from './changes.js';
import { create, privatePath, prune, replace, Store } from './storage.js';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const proofSchema = z.strictObject({ identity: digest, applied: digest.optional() });
const parents = ['.agents', '.agents/skills', '.agents/skills/rnbox'] as const;
const directory = z.strictObject({ path: z.enum(parents), dev: z.string(), ino: z.string() });
const standalone = z.strictObject({
  version: z.literal(1), root: z.string(), after: digest, identity: digest, digest, directories: z.array(directory),
});
const transaction = standalone.extend({
  action: z.enum(['create', 'migrate', 'restore', 'remove']), target: z.uuid().nullable(),
  project: digest, before: digest.nullable(), previous: digest.nullable(), identity: digest.nullable(),
  stage: z.uuid(), missing: z.array(z.enum(parents)),
});
type Transaction = z.infer<typeof transaction>;
type Options = { command: 'plan' | 'apply' | 'remove', legacy: boolean, digest: string | undefined };

function read<T>(file: string, schema: z.ZodType<T>) {
  if (!privatePath(file, true)) return;
  let value: unknown;
  try { value = JSON.parse(readFileSync(file, 'utf8')); } catch { /* Invalid or inaccessible state. */ }
  const data = schema.safeParse(value);
  check(data.success);
  return data.data;
}

function save(file: string, value: unknown) {
  replace(file, JSON.stringify(value), 0o600, () => { privatePath(file, true); });
}

function identity(path: string) {
  const stat = lstatSync(path, { bigint: true });
  return hash([stat.dev, stat.ino, stat.birthtimeNs].join('/'));
}

// Only exact v1 guides predate file identities. A missing proof for a new file is a conflict.
export function checkEmbeddedSkill(store: Store, state: Journal, item: Entry) {
  if (item.path !== skill) return;
  const proof = read(store.stage(state) + '.skill', proofSchema);
  check(proof ? proof.identity === identity(join(store.root, skill)) : item.after === hash(guide(store, true, state)), skill);
  return proof?.applied;
}

export function publishEmbeddedSkill(store: Store, state: Journal, text: string) {
  const stage = store.stage(state) + '.skill-stage';
  create(stage, text);
  save(store.stage(state) + '.skill', { identity: identity(stage) });
  check(!inspectFile(store.root, skill), skill);
  linkSync(stage, join(store.root, skill));
  unlinkSync(stage);
}

// If link() succeeded just before a crash, drop only the private link before
// inspectFile checks that the project file has exactly one name.
export function releaseEmbeddedStage(store: Store, state: Journal) {
  const stage = store.stage(state) + '.skill-stage';
  const stat = exists(stage);
  if (!stat) return;
  const item = state.files[state.pending - 1];
  check(state.phase === 'applying' && item?.path === skill && stat.isFile() && stat.uid === process.getuid!() &&
    (stat.mode & 0o777) === 0o600 && hash(readFileSync(stage, 'utf8')) === item.after, skill);
  const proof = read(store.stage(state) + '.skill', proofSchema);
  if (proof) check(proof.identity === identity(stage), skill);
  if (stat.nlink !== 1) check(stat.nlink === 2 && proof && identity(join(store.root, skill)) === proof.identity, skill);
  unlinkSync(stage);
}

function current(root: string, missing?: Set<string>) {
  const item = inspectFile(root, skill, missing);
  if (!item) return null;
  check(item.mode === 0o600, skill);
  return { after: hash(item.text), identity: identity(join(root, skill)) };
}

export function standaloneState(store: Store) {
  const state = read(store.path + '.meta', standalone);
  if (state) {
    const file = current(store.root);
    check(state.root === store.root && file?.after === state.after && file.identity === state.identity, skill);
  }
  return state;
}

function renderV1(template: string, { installation: { platform, policy } }: Journal) {
  return template.replace('{{platform}}', platform)
    .replace('{{capabilities}}', policy.capabilities.join(', '))
    .replace('{{testData}}', String(policy.testData));
}

// Recognize the original v1 bytes without shipping the retired text. Check
// both the fixed template and the three values from this installation.
function originalV1(text: string, state: Journal) {
  const { platform, policy } = state.installation;
  const template = text.replace(' ' + platform + ' ', ' {{platform}} ')
    .replace(' ' + policy.capabilities.join(', ') + '.', ' {{capabilities}}.')
    .replace('testData=' + policy.testData + '.', 'testData={{testData}}.');
  return hash(template) === '3dee9552156a8c68da11e7b66c79381ee9f8def8faa877181cc660d5dd6349f0' &&
    renderV1(template, state) === text;
}

function guide(store: Store, legacy: boolean, state?: Journal) {
  const base = join(sourceRoot, 'src/embedded-setup');
  if (!legacy) return readFileSync(join(base, 'SKILL.md'), 'utf8');
  if (!state) throw new SetupError('META_LEGACY', 'The legacy guide is available only for Embedded installations.');
  const backup = store.stage(state) + '.skill-v1';
  if (privatePath(backup, true)) {
    const text = readFileSync(backup, 'utf8');
    check(originalV1(text, state), skill);
    return text;
  }
  const installed = inspectFile(store.root, skill);
  if (installed && originalV1(installed.text, state)) return installed.text;
  return renderV1(readFileSync(join(base, 'legacy-skill-v1.txt'), 'utf8'), state);
}

function embeddedEntry(store: Store, state?: Journal) {
  if (!state) {
    check(!exists(join(store.root, '.rnbox/embedded')) && !installations(store.home).some(i => i.projectRoot === store.root));
    return;
  }
  if (state.phase !== 'installed')
    throw new SetupError('SETUP_PENDING', 'Finish the interrupted embedded apply or remove operation first.');
  store.registration(state);
  const entries = state.files.filter(item => item.path === skill);
  const [item] = entries;
  check(state.pending === state.files.length && entries.length <= 1 && !Object.keys(state.restored).length);
  if (item) check(item.mode === 0o600 && item.before === null && !item.insertions.length, skill);
  return item;
}

function result(action: string, target: string | null, digest: string, changed: boolean) {
  return { action, owner: target ? 'embedded' : 'standalone', path: skill, digest, changed };
}

// Publish the first missing directory as a unit, or link a single new file
// without clobbering an existing one. Remember identities before publication.
function stage(store: Store, tx: Transaction, state?: Journal) {
  // Preserve a verified original only for explicit rollback of that installation.
  if (tx.action === 'migrate' && state) {
    const prior = inspectFile(store.root, skill);
    if (prior && hash(prior.text) === tx.before && originalV1(prior.text, state)) {
      const backup = store.stage(state) + '.skill-v1';
      if (privatePath(backup, true)) check(readFileSync(backup, 'utf8') === prior.text, skill);
      else replace(backup, prior.text, 0o600, () => check(!exists(backup), skill));
    }
  }
  const text = guide(store, tx.action === 'restore', state);
  check(hash(text) === tx.after, skill);
  const path = join(store.work, tx.stage);
  const prefix = tx.missing[0] ?? skill;
  for (const part of tx.missing) {
    const dir = path + part.slice(prefix.length);
    if (!privatePath(dir)) mkdirSync(dir, { mode: 0o700 });
    const stat = lstatSync(dir, { bigint: true });
    tx.directories.push({ path: part, dev: String(stat.dev), ino: String(stat.ino) });
  }
  const file = path + skill.slice(prefix.length);
  if (privatePath(file, true)) check(hash(readFileSync(file, 'utf8')) === tx.after);
  else create(file, text);
  tx.identity = identity(file);
  save(store.path + '.pending', tx);
}

function resume(tx: Transaction): never {
  const command = tx.action === 'remove' ? 'remove' :
    'apply ' + (tx.action === 'restore' ? '--legacy ' : '') + '--plan ' + tx.digest;
  throw new SetupError('META_PENDING', 'To finish the operation in the same project, rerun skills meta ' + command);
}

function commit(store: Store, tx: Transaction, state?: Journal) {
  const { root } = store;
  const pending = store.path + '.pending';
  const record = store.path + '.meta';
  const file = join(root, skill);
  const staged = join(store.work, tx.stage);
  const entry = embeddedEntry(store, state);
  check(tx.root === root && tx.project === identity(root) && (entry ? state!.installation.installationId : null) === tx.target);
  if (entry) check(entry.after === tx.before || entry.after === tx.after);
  if (tx.action === 'remove') {
    check(!entry);
    if (current(root)) {
      const prior = standaloneState(store);
      check(prior && prior.identity === tx.previous && prior.after === tx.before);
      unlinkSync(file);
    }
    prune(root, tx.directories);
    if (privatePath(record, true)) unlinkSync(record);
  } else {
    if (!tx.identity) stage(store, tx, state);
    // A crash after link() can leave two names for the same staged inode.
    if (tx.action === 'create' && !tx.missing.length && exists(staged) && exists(file) &&
        identity(file) === tx.identity && identity(staged) === tx.identity) unlinkSync(staged);
    const missing = new Set<string>();
    const prior = current(root, missing);
    if (prior?.identity !== tx.identity) {
      check((prior?.after ?? null) === tx.before && (prior?.identity ?? null) === tx.previous, skill);
      const prefix = tx.missing[0] ?? skill;
      const source = staged + skill.slice(prefix.length);
      check(isDeepStrictEqual([...missing], tx.missing) && privatePath(source, true) &&
        identity(source) === tx.identity && hash(readFileSync(source, 'utf8')) === tx.after, skill);
      if (prior || tx.missing.length) renameSync(staged, join(root, prefix));
      else {
        linkSync(staged, file);
        unlinkSync(staged);
      }
    }
    const published = current(root);
    check(published?.identity === tx.identity && published.after === tx.after, skill);
    if (entry) {
      const proof = store.stage(state!) + '.skill';
      if (tx.action === 'restore') {
        if (privatePath(proof, true)) unlinkSync(proof);
      } else save(proof, { identity: tx.identity, applied: tx.digest });
      entry.after = tx.after;
      store.save(state!);
    } else {
      const { version, identity, digest, after, directories } = tx;
      save(record, standalone.parse({ version, root, identity, digest, after, directories }));
    }
  }
  unlinkSync(pending);
  return result(tx.action, tx.target, tx.digest, true);
}

export function manageMeta(root: string, options: Options) {
  const store = new Store(root);
  return store.exclusive(async state => {
    const pending = store.path + '.pending';
    const tx = read(pending, transaction);
    if (tx) {
      if (tx.action === 'remove' ? options.command !== 'remove' :
        options.digest !== tx.digest || options.legacy !== (tx.action === 'restore')) resume(tx);
      return commit(store, tx, state);
    }
    const entry = embeddedEntry(store, state);
    const own = standaloneState(store);
    const missing = new Set<string>();
    const file = current(root, missing);
    check(!(entry && own) && (entry?.after ?? own?.after) === file?.after, skill);
    const applied = entry ? checkEmbeddedSkill(store, state!, entry) : own?.digest;
    const target = entry ? state!.installation.installationId : null;
    const removing = options.command === 'remove';
    if (removing && target) throw new SetupError('META_OWNED',
      'Embedded owns this guide. Running embedded remove --target <uuid> also removes the bridge.');
    const text = removing ? '' : guide(store, options.legacy, entry ? state : undefined);
    const after = hash(text);
    const before = file?.after ?? null;
    const project = identity(root);
    const plan = (from: string | null) => hash(JSON.stringify({
      root, project, home: store.home, target, from, after, removing, missing: [...missing],
      identity: options.legacy ? undefined : file?.identity,
    }));
    const digest = plan(before);
    const action = removing ? file ? 'remove' : 'unchanged' : !file ? 'create' :
      before === after ? 'unchanged' : options.legacy ? 'restore' : 'migrate';
    if (options.command === 'plan') return result(action, target, digest, false);
    if (!removing && options.digest !== digest) {
      const replay = action === 'unchanged' &&
        (applied === options.digest || options.legacy && plan(hash(guide(store, false))) === options.digest);
      if (!replay) throw new SetupError('PLAN_CHANGED', 'Review the new skills meta plan before applying it.');
    }
    if (action === 'unchanged') return result(action, target, options.digest ?? digest, false);
    const next = transaction.parse({
      version: 1, root, project, action, target, before, after, previous: file?.identity ?? null, identity: null,
      digest, stage: randomUUID(), directories: own?.directories ?? [], missing: [...missing],
    });
    // Do not leave an unfinishable transaction if publication would cross volumes.
    const parent = dirname(join(root, next.missing[0] ?? skill));
    if (!removing && lstatSync(parent).dev !== lstatSync(store.work).dev)
      throw new SetupError('META_VOLUME', 'Atomic writes require the project and RNBOX_HOME to be on the same volume.');
    // Record the private stage name before its first write so a retry can reuse it.
    try {
      save(pending, next);
      return commit(store, next, state);
    } catch (error) {
      if (error instanceof SetupError || !exists(pending)) throw error;
      resume(next);
    }
  }, { meta: true, preview: options.command === 'plan' });
}
