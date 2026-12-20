import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { releaseManifest, type ReleaseManifest, type ReleaseSnapshot } from './evaluate.js';
import { decode, readLimited, verifyFile, verifyParent, type Source } from './source.js';

const day = 86_400_000;
const retry = 300_000;
const lease = 6_000;
const timestamp = z.int().nonnegative();
const cache = z.strictObject({
  success: z.strictObject({ at: timestamp, manifest: releaseManifest }).optional(),
  failure: timestamp.optional(),
  pending: z.strictObject({ at: timestamp, id: z.uuid() }).optional(),
});
type Cache = z.infer<typeof cache>;
export type Location = { home: string, source: Source };

function directory(path: string, create: boolean) {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o700) throw Error();
  return true;
}

function base({ home, source }: Location, create = false) {
  verifyParent(home);
  const dir = join(home, 'updates');
  if (!directory(home, create) || !directory(dir, create)) return;
  return join(dir, createHash('sha256').update(JSON.stringify([source.address, source.channel])).digest('hex'));
}

function load(file: string, channel: string): Cache {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return {};
  verifyFile(stat, true);
  const data = readLimited(file, true);
  try {
    const entry = cache.parse(decode(data));
    if (!entry.success || entry.success.manifest.channel === channel) return entry;
  } catch { /* A damaged private document can be replaced by a successful fetch. */ }
  return {};
}

function save(file: string, value: Cache) {
  const tmp = file + '.' + randomUUID();
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, JSON.stringify(cache.parse(value))); }
    finally { closeSync(fd); }
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat) verifyFile(stat, true);
    renameSync(tmp, file);
  } finally { if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp); }
}

// Only hold the OS lock around the read-modify-rename. A worker never holds it during I/O to the source.
function exclusive<T>(location: Location, action: (file: string, data: Cache) => T) {
  const path = base(location, true)!;
  const lock = path + '.lock';
  try { writeFileSync(lock, '', { flag: 'wx', mode: 0o600 }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  verifyFile(lstatSync(lock), true);
  for (const suffix of ['-journal', '-shm', '-wal'])
    if (lstatSync(lock + suffix, { throwIfNoEntry: false })) throw Error();
  const db = new DatabaseSync(lock, { timeout: 100 });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
    const file = path + '.json';
    return action(file, load(file, location.source.channel));
  } finally { db.close(); }
}

function recent(at: number | undefined, now: number, ttl: number) {
  return at !== undefined && at <= now && now - at < ttl;
}

function inspect(data: Cache, now: number): { snapshot: ReleaseSnapshot, due: boolean } {
  if (data.success && recent(data.success.at, now, day))
    return { snapshot: { state: 'fresh', manifest: data.success.manifest }, due: false };
  if (recent(data.pending?.at, now, lease)) return { snapshot: { state: 'pending' }, due: false };
  const state = data.success && data.success.at <= now ? 'stale' : 'unknown';
  return { snapshot: { state }, due: !recent(data.failure, now, retry) };
}

export function readCache(location: Location, clock = Date.now) {
  const path = base(location);
  return inspect(path ? load(path + '.json', location.source.channel) : {}, clock());
}

export function reserve(location: Location, clock = Date.now): { snapshot: ReleaseSnapshot, id?: string } {
  const current = readCache(location, clock);
  if (!current.due) return current;
  return exclusive(location, (file, data) => {
    const now = clock();
    const checked = inspect(data, now);
    if (!checked.due) return checked;
    const id = randomUUID();
    const success = checked.snapshot.state === 'stale' ? data.success : undefined;
    save(file, { success, pending: { id, at: now } });
    return { snapshot: { state: 'pending' as const }, id };
  });
}

export function owns(location: Location, id: string, now: number) {
  const path = base(location);
  const pending = path && load(path + '.json', location.source.channel).pending;
  return !!pending && pending.id === id && recent(pending.at, now, lease);
}

export function finish(location: Location, id: string, now: number, manifest?: ReleaseManifest) {
  exclusive(location, (file, data) => {
    if (data.pending?.id !== id || !recent(data.pending.at, now, lease)) return;
    save(file, manifest ? { success: { at: now, manifest } } : { success: data.success, failure: now });
  });
}
