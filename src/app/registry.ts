import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { AppError, installation, type Installation } from '@rnbox/client';
import { bridgeVersion, installationV3, installationV4, type InspectorOwner } from '@rnbox/client/embedded';
import { connection } from '@rnbox/client/protocol';
import { address, type Address } from '../commands.js';

export function appHome() {
  return resolve(process.env.RNBOX_HOME ?? join(homedir(), '.rnbox'));
}
export function projectRoot(project = process.cwd()) {
  let dir = realpathSync(project);
  for (;;) {
    if (lstatSync(join(dir, 'package.json'), { throwIfNoEntry: false })?.isFile()) return dir;
    if (lstatSync(join(dir, '.git'), { throwIfNoEntry: false }) || dirname(dir) === dir)
      throw new AppError('NO_PROJECT');
    dir = dirname(dir);
  }
}
function safe(path: string, file = false, create = false) {
  if (create && !file && !lstatSync(path, { throwIfNoEntry: false })) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  const s = lstatSync(path, { throwIfNoEntry: false });
  if (!s) return false;
  if (
    s.uid !== process.getuid!() ||
    (s.mode & 0o777) !== (file ? 0o600 : 0o700) ||
    !(file ? s.isFile() && s.nlink === 1 : s.isDirectory())
  )
    throw new AppError('UNSAFE_STATE');
  return true;
}
function directory(home: string, keys: string[], create = false) {
  let path = home;
  for (const key of ['', ...keys]) {
    path = join(path, key);
    if (!safe(path, false, create)) return;
  }
  return path;
}
function read<T>(path: string, schema: z.ZodType<T>): T {
  if (!safe(path, true)) throw new AppError('MISSING_STATE');
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > 65536 ||
      info.uid !== process.getuid!() ||
      (info.mode & 0o777) !== 0o600
    )
      throw new AppError('UNSAFE_STATE');
    return schema.parse(JSON.parse(readFileSync(fd, 'utf8')));
  } catch {
    throw new AppError('INVALID_STATE');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
const legacyInstallation = z.union([installation, installationV3]);
function canonical(root: string) {
  try { return realpathSync(root); }
  catch { return resolve(root); }
}
export function installations(home = appHome()) {
  const items: Installation[] = [];
  const ids = new Set<string>(), roots = new Set<string>();
  for (const name of ['installations', 'installations-v4']) {
    const root = directory(home, ['embedded', name]);
    if (!root) continue;
    for (const id of readdirSync(root)) {
      const path = join(root, id);
      if (!z.uuid().safeParse(id).success || !safe(path) || ids.has(id)) throw new AppError('INVALID_STATE');
      const file = join(path, 'installation.json');
      const item = name === 'installations' ? read(file, legacyInstallation) : read(file, installationV4);
      const project = canonical(item.projectRoot);
      if (item.installationId !== id || (name === 'installations-v4' && roots.has(project)))
        throw new AppError('INVALID_STATE');
      ids.add(id);
      roots.add(project);
      items.push(item);
    }
  }
  return items;
}
export function readConnection(id: string, home = appHome()) {
  const item = installations(home).find(i => i.installationId === id);
  if (!item) throw new AppError('NO_TARGET');
  const dir = join(installationDirectory(home, item), id);
  if (!safe(dir)) throw new AppError('NO_TARGET');
  return read(join(dir, 'connection.json'), connection);
}
export const key = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function profilePath(home: string, root: string, target: string) {
  const dir = directory(home, ['profiles'], true)!;
  const path = join(dir, key([root, target]) + '.db');
  if (!safe(path, true)) {
    try {
      closeSync(openSync(path, 'wx', 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !safe(path, true)) throw new AppError('UNSAFE_STATE');
    }
  }
  for (const suffix of ['-journal', '-shm', '-wal']) safe(path + suffix, true);
  return path;
}
export function embeddedSocket(item: Pick<Installation, 'installationId' | 'platform'>, home = appHome()) {
  const name = key([home, item.installationId, item.platform]).slice(0, 32);
  const dir =
    Buffer.byteLength(join(home, 'embedded', 'run', name + '.sock')) < 104
      ? directory(home, ['embedded', 'run'], true)!
      : '/tmp/rnbox-embedded-' + process.getuid!();
  if (!safe(dir, false, true)) throw new AppError('UNSAFE_STATE');
  return join(dir, name + '.sock');
}

export type Target =
  | { mode: 'embedded'; item: Installation }
  | { mode: 'hosted'; address: Address; name: string; platform: 'android' | 'ios' | 'unknown' };
export type ConnectOptions = {
  project?: string;
  contextId?: string;
  targetId?: string;
  session?: string;
  testData?: boolean;
  networkInspector?: boolean;
};
const binding = z.strictObject({
  version: z.literal(1),
  contextId: z.uuid(),
  networkProfile: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  projectRoot: z.string(),
  testData: z.boolean(),
  target: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('embedded'), installationId: z.uuid(), platform: installation.shape.platform }),
    z.strictObject({ mode: z.literal('hosted'), address }),
  ]),
});
function identity(t: Target): z.infer<typeof binding>['target'] {
  if (t.mode === 'hosted') return { mode: t.mode, address: address.parse(t.address) };
  return { mode: t.mode, installationId: t.item.installationId, platform: t.item.platform };
}
export function targetId(t: Target) {
  return t.mode === 'embedded' ? t.item.installationId : 'hosted-' + key(identity(t)).slice(0, 32);
}
function fingerprint(item: Installation) {
  if ('networkInspector' in item.policy) return key(item.policy.networkInspector);
}
export function bindTarget(home: string, root: string, target: Target, testData?: boolean, inspector = true) {
  const contextId = randomUUID();
  const dir = directory(home, ['contexts', key(root)], true)!;
  const data = binding.parse({
    version: 1,
    contextId,
    projectRoot: root,
    target: identity(target),
    ...(inspector && target.mode === 'embedded' && { networkProfile: fingerprint(target.item) }),
    testData: target.mode === 'embedded' ? target.item.policy.testData && testData !== false : testData === true,
  });
  writeFileSync(join(dir, contextId + '.json'), JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  return contextId;
}
function lookupBinding(home: string, root: string, contextId: string | undefined, explicit: boolean) {
  const dir = directory(home, ['contexts', key(root)]);
  if (contextId !== undefined) {
    const path = dir && z.uuid().safeParse(contextId).success && join(dir, contextId + '.json');
    if (path && safe(path, true)) {
      const bound = read(path, binding);
      if (bound.contextId !== contextId || bound.projectRoot !== root) throw new AppError('CONTEXT_LOST');
      return bound;
    } else if (!explicit) throw new AppError('CONTEXT_LOST');
  } else if (!explicit && dir) throw new AppError('CONTEXT_REQUIRED');
}

// Verify the stored grant at the listener, including calls made by another process.
export function authorizeInspector(home: string, item: Installation, owner: InspectorOwner) {
  const current = installations(home).find(i => i.installationId === item.installationId);
  if (!current || current.projectRoot !== item.projectRoot || current.platform !== item.platform ||
      !fingerprint(item) || key(current.policy) !== key(item.policy)) throw new AppError('STALE_TARGET');
  if (owner.kind === 'temporary') return;
  const bound = lookupBinding(home, item.projectRoot, owner.id, false);
  if (!bound || bound.networkProfile !== fingerprint(item) ||
      key(bound.target) !== key(identity({ mode: 'embedded', item }))) throw new AppError('SECURE');
}

// Lifecycle commands must be able to check a binding without contacting either server.
export function boundMode(contextId: string) {
  return lookupBinding(appHome(), projectRoot(), contextId, false)?.target.mode;
}

// Run after unpublishing this installation under its lifecycle lock. Keep the
// context directory: even a lost environment must not fall through to Hosted.
export function forgetEmbeddedState(home: string, root: string, installationId: string): void {
  if (!z.uuid().safeParse(installationId).success) throw new AppError('INVALID_OPTIONS');
  if (directory(home, ['embedded', 'installations', installationId]) ||
      directory(home, ['embedded', 'installations-v4', installationId])) throw new AppError('BUSY');
  const dir = directory(home, ['contexts', key(root)]);
  const files: string[] = [];
  if (dir) {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json') || !z.uuid().safeParse(name.slice(0, -5)).success) continue;
      const file = join(dir, name);
      const data = read(file, binding);
      if (data.contextId + '.json' !== name || data.projectRoot !== root) throw new AppError('INVALID_STATE');
      if (data.target.mode === 'embedded' && data.target.installationId === installationId) files.push(file);
    }
  }
  const profiles = directory(home, ['profiles']);
  if (profiles && safe(join(profiles, key([root, installationId]) + '.db'), true)) {
    const path = profilePath(home, root, installationId);
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(path, { timeout: 0 });
      db.exec('PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE');
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='recording'").get())
        db.exec('DELETE FROM recording');
      db.exec('COMMIT');
    } catch (e) {
      throw new AppError((e as { errcode?: number }).errcode === 5 ? 'BUSY' : 'INVALID_STATE');
    } finally {
      db?.close();
    }
  }
  for (const file of files) unlinkSync(file);
}

export function choose(home: string, root: string, options: ConnectOptions, targets: Target[]) {
  const { session, targetId: id, contextId } = options;
  if (session !== undefined && id !== undefined) throw new AppError('INVALID_OPTIONS');
  const explicit = session !== undefined || id !== undefined;
  const bound = lookupBinding(home, root, contextId, explicit);

  const candidates = targets.filter((t) => {
    if (session !== undefined) return t.mode === 'hosted' && t.name === session;
    if (id !== undefined) return targetId(t) === id;
    return !bound || key(identity(t)) === key(bound.target);
  });
  if (!candidates.length) throw new AppError(bound && !explicit ? 'STALE_TARGET' : 'NO_TARGET');
  if (candidates.length !== 1) throw new AppError('AMBIGUOUS_TARGET', 'rejected', candidates.map(targetId));
  const target = candidates[0]!;
  // A one-off selector changes only the address. It never transfers a grant to another address.
  const permitted =
    target.mode === 'embedded'
      ? target.item.policy.testData
      : options.testData === true || (!!bound && key(identity(target)) === key(bound.target));
  return {
    target,
    networkInspector: target.mode === 'embedded' && !!fingerprint(target.item) && options.networkInspector !== false &&
      (contextId === undefined || (!!bound && key(bound.target) === key(identity(target)) &&
        bound.networkProfile === fingerprint(target.item))),
    testData: permitted && options.testData !== false && (contextId === undefined || bound?.testData === true),
  };
}

export function installationDirectory(home: string, item: Installation) {
  return join(home, 'embedded', bridgeVersion(item.policy) === 4 ? 'installations-v4' : 'installations');
}
