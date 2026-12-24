import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { AppError, type Destination } from '@rnbox/client';
import { binding as metroBinding } from '@rnbox/client/session';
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
function read<T>(path: string, schema: z.ZodType<T>,
  { expectedVersion, maxBytes = 65536 }: { expectedVersion?: number; maxBytes?: number } = {}): T {
  if (!safe(path, true)) throw new AppError('MISSING_STATE');
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > maxBytes ||
      info.uid !== process.getuid!() ||
      (info.mode & 0o777) !== 0o600
    )
      throw new AppError('UNSAFE_STATE');
    const value: unknown = JSON.parse(readFileSync(fd, 'utf8'));
    if (expectedVersion !== undefined && value && typeof value === 'object' && 'version' in value &&
        typeof value.version === 'number' && value.version !== expectedVersion)
      throw new AppError('VERSION_MISMATCH');
    return schema.parse(value);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('INVALID_STATE');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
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
export type Target =
  | { mode: 'embedded'; item: Destination }
  | { mode: 'hosted'; address: Address; name: string; platform: 'android' | 'ios' | 'unknown' };
export type ConnectOptions = {
  project?: string;
  contextId?: string;
  targetId?: string;
  session?: string;
  testData?: boolean;
};
const binding = z.strictObject({
  version: z.literal(1),
  contextId: z.uuid(),
  projectRoot: z.string(),
  testData: z.boolean().optional(),
  target: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('embedded'), binding: metroBinding }),
    z.strictObject({ mode: z.literal('hosted'), address }),
  ]),
});
function identity(t: Target): z.infer<typeof binding>['target'] {
  if (t.mode === 'hosted') return { mode: t.mode, address: address.parse(t.address) };
  return { mode: t.mode, binding: t.item.peer.binding };
}
export function targetId(t: Target) {
  return t.mode === 'embedded' ? t.item.peer.binding.targetId : 'hosted-' + key(identity(t)).slice(0, 32);
}
export function bindTarget(home: string, root: string, target: Target, testData?: boolean) {
  const contextId = randomUUID();
  const dir = directory(home, ['contexts', key(root)], true)!;
  const data = binding.parse({
    version: 1,
    contextId,
    projectRoot: root,
    target: identity(target),
    ...(target.mode === 'hosted' && { testData: testData === true }),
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

// Lifecycle commands must be able to check a binding without contacting either server.
export function boundMode(contextId: string) {
  return lookupBinding(appHome(), projectRoot(), contextId, false)?.target.mode;
}

export function choose(home: string, root: string, options: ConnectOptions, targets: Target[]) {
  const { session, targetId: id, contextId } = options;
  if (session !== undefined && id !== undefined) throw new AppError('INVALID_OPTIONS');
  const explicit = session !== undefined || id !== undefined;
  const hasEmbedded = targets.some(t => t.mode === 'embedded');
  const bound = lookupBinding(home, root, contextId, explicit || (contextId === undefined && hasEmbedded));

  const candidates = targets.filter((t) => {
    if (session !== undefined) return t.mode === 'hosted' && t.name === session;
    if (id !== undefined) return targetId(t) === id;
    return !bound || key(identity(t)) === key(bound.target);
  });
  if (!candidates.length) throw new AppError(id || (bound && !explicit) ? 'STALE_TARGET' : 'NO_TARGET');
  if (candidates.length !== 1) throw new AppError('AMBIGUOUS_TARGET', 'rejected', candidates.map(targetId),
    candidates.map(t => ({ targetId: targetId(t), ...(t.mode === 'hosted'
      ? { platform: t.platform, appId: t.name } : { platform: t.item.peer.platform, appId: t.item.peer.appId }) })));
  const target = candidates[0]!;
  if (target.mode === 'embedded') {
    if (options.testData !== undefined) throw new AppError('INVALID_OPTIONS');
    return { target, testData: false };
  }
  const grant = bound && key(bound.target) === key(identity(target)) ? bound : undefined;
  const permitted = options.testData === true || !!grant;
  return { target, testData: permitted && options.testData !== false && (contextId === undefined || grant?.testData === true) };
}
