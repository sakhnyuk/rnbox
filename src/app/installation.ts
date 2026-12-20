import { lstatSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { AppError, type Installation } from '@rnbox/client';
import { installations } from './registry.js';

export type ListenerTarget = Pick<Installation, 'installationId' | 'platform' | 'projectRoot'>;
export type Address = Pick<ListenerTarget, 'installationId' | 'platform'>;

export function lookup(home: string, target: Address & { projectRoot?: string }) {
  const item = installations(home).find(i => i.installationId === target.installationId);
  if (!item) throw new AppError('NO_TARGET');
  if (item.platform !== target.platform || (target.projectRoot !== undefined && item.projectRoot !== target.projectRoot))
    throw new AppError('STALE_TARGET');
  return item;
}

// Like the build cache, keep a stable lock inode. Process exit releases SQLite's lock.
export async function withInstallation<T>(home: string, target: Address & { projectRoot?: string },
  work: (item: Installation) => Promise<T> | T): Promise<T> {
  const item = lookup(home, target);
  const file = join(home, 'embedded', item.installationId + '.lock');
  try {
    writeFileSync(file, '', { mode: 0o600, flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw new AppError('UNSAFE_STATE');
  }
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o600)
    throw new AppError('UNSAFE_STATE');
  // The lock has no tables or writes. Never let recovery touch an unexpected sidecar.
  for (const suffix of ['-journal', '-shm', '-wal']) {
    if (lstatSync(file + suffix, { throwIfNoEntry: false })) throw new AppError('UNSAFE_STATE');
  }
  const db = new DatabaseSync(file, { timeout: 0 });
  try {
    const end = Date.now() + 3000;
    for (;;) {
      try { db.exec('PRAGMA trusted_schema=OFF; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE'); break; }
      catch (e) {
        if (!(e instanceof Error && 'errcode' in e && e.errcode === 5)) throw new AppError('INVALID_STATE');
        if (Date.now() >= end) throw new AppError('BUSY');
        await delay(25);
      }
    }
    const current = lookup(home, target);
    return await work(current);
  } finally { db.close(); }
}
