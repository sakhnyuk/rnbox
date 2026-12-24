import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { check, exists, hash, inspectSkill, SetupError, skill, sourceRoot } from './changes.js';
import { create, privatePath, prune, replace, Store } from './storage.js';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const parents = ['.agents', '.agents/skills', '.agents/skills/rnbox'] as const;
const directory = z.strictObject({ path: z.enum(parents), dev: z.string(), ino: z.string() });
const standalone = z.strictObject({
  version: z.literal(1), root: z.string(), after: digest, identity: digest, digest, directories: z.array(directory),
});
const transaction = standalone.extend({
  action: z.enum(['create', 'remove']),
  project: digest, before: digest.nullable(), previous: digest.nullable(), identity: digest.nullable(),
  stage: z.uuid(), missing: z.array(z.enum(parents)),
});
type Transaction = z.infer<typeof transaction>;
type Options = { command: 'plan' | 'apply' | 'remove', digest: string | undefined };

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

function current(root: string, missing?: Set<string>) {
  const item = inspectSkill(root, missing);
  if (!item) return null;
  check(item.mode === 0o600, skill);
  return { after: hash(item.text), identity: identity(join(root, skill)) };
}

function standaloneState(store: Store) {
  const state = read(store.path + '.meta', standalone);
  if (state) {
    const file = current(store.root);
    check(state.root === store.root && file?.after === state.after && file.identity === state.identity, skill);
  }
  return state;
}

function guide() {
  return readFileSync(join(sourceRoot, 'src/embedded-setup/SKILL.md'), 'utf8');
}

function result(action: string, digest: string, changed: boolean) {
  return { action, owner: 'standalone', path: skill, digest, changed };
}

// Publish the first missing directory as a unit, or link a single new file
// without clobbering an existing one. Remember identities before publication.
function stage(store: Store, tx: Transaction) {
  const text = guide();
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
  const command = tx.action === 'remove' ? 'remove' : 'apply --plan ' + tx.digest;
  throw new SetupError('META_PENDING', 'To finish the operation in the same project, rerun skills meta ' + command);
}

function commit(store: Store, tx: Transaction) {
  const { root } = store;
  const pending = store.path + '.pending';
  const record = store.path + '.meta';
  const file = join(root, skill);
  const staged = join(store.work, tx.stage);
  check(tx.root === root && tx.project === identity(root));
  if (tx.action === 'remove') {
    if (current(root)) {
      const prior = standaloneState(store);
      check(prior && prior.identity === tx.previous && prior.after === tx.before);
      unlinkSync(file);
    }
    prune(root, tx.directories);
    if (privatePath(record, true)) unlinkSync(record);
  } else {
    if (!tx.identity) stage(store, tx);
    // A crash after link() can leave two names for the same staged inode.
    if (!tx.missing.length && exists(staged) && exists(file) &&
        identity(file) === tx.identity && identity(staged) === tx.identity) unlinkSync(staged);
    const missing = new Set<string>();
    const prior = current(root, missing);
    if (prior?.identity !== tx.identity) {
      check(!prior, skill);
      const prefix = tx.missing[0] ?? skill;
      const source = staged + skill.slice(prefix.length);
      check(isDeepStrictEqual([...missing], tx.missing) && privatePath(source, true) &&
        identity(source) === tx.identity && hash(readFileSync(source, 'utf8')) === tx.after, skill);
      if (tx.missing.length) renameSync(staged, join(root, prefix));
      else {
        linkSync(staged, file);
        unlinkSync(staged);
      }
    }
    const published = current(root);
    check(published?.identity === tx.identity && published.after === tx.after, skill);
    const { version, digest, after, directories } = tx;
    save(record, standalone.parse({ version, root, identity: tx.identity, digest, after, directories }));
  }
  unlinkSync(pending);
  return result(tx.action, tx.digest, true);
}

export function manageMeta(root: string, options: Options) {
  const store = new Store(root);
  return store.exclusive(() => {
    const pending = store.path + '.pending';
    const tx = read(pending, transaction);
    if (tx) {
      if (tx.action === 'remove' ? options.command !== 'remove' : options.digest !== tx.digest) resume(tx);
      return commit(store, tx);
    }
    const own = standaloneState(store);
    const missing = new Set<string>();
    const file = current(root, missing);
    check(own?.after === file?.after, skill);
    const removing = options.command === 'remove';
    const after = hash(removing ? '' : guide());
    const before = file?.after ?? null;
    const project = identity(root);
    const digest = hash(JSON.stringify({
      root, project, home: store.home, before, after, removing, missing: [...missing], identity: file?.identity,
    }));
    if (!removing && file && before !== after)
      throw new SetupError('META_CHANGED', 'To replace the previous guide, remove it explicitly and plan again.');
    const action = removing ? file ? 'remove' : 'unchanged' : file ? 'unchanged' : 'create';
    if (options.command === 'plan') return result(action, digest, false);
    if (!removing && options.digest !== digest && options.digest !== own?.digest)
      throw new SetupError('PLAN_CHANGED', 'Review the new skills meta plan before applying it.');
    if (action === 'unchanged') return result(action, options.digest ?? digest, false);
    const next = transaction.parse({
      version: 1, root, project, action, before, after, previous: file?.identity ?? null, identity: null,
      digest, stage: randomUUID(), directories: own?.directories ?? [], missing: [...missing],
    });
    // Do not leave an unfinishable transaction if publication would cross volumes.
    const parent = dirname(join(root, next.missing[0] ?? skill));
    if (!removing && lstatSync(parent).dev !== lstatSync(store.work).dev)
      throw new SetupError('META_VOLUME', 'Atomic writes require the project and RNBOX_HOME to be on the same volume.');
    // Record the private stage name before its first write so a retry can reuse it.
    try {
      save(pending, next);
      return commit(store, next);
    } catch (error) {
      if (error instanceof SetupError || !exists(pending)) throw error;
      resume(next);
    }
  }, options.command === 'plan');
}
