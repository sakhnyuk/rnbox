import { randomUUID } from 'node:crypto';
import {
  chmodSync, lstatSync, mkdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { appHome, key } from '../app/registry.js';
import { check, exists, SetupError } from './changes.js';

function repository(path: string) {
  for (let dir = path; ; dir = dirname(dir)) {
    if (exists(join(dir, '.git'))) return dir;
    if (dir === dirname(dir)) return;
  }
}

export function privatePath(path: string, file = false) {
  const stat = exists(path);
  if (stat) check(stat.uid === process.getuid!() &&
    (file ? stat.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600 :
      stat.isDirectory() && (stat.mode & 0o777) === 0o700));
  return !!stat;
}

function directory(path: string) {
  if (!exists(path)) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  }
  check(privatePath(path));
}

export function create(path: string, text: string) {
  writeFileSync(path, text, { flag: 'wx', mode: 0o600, flush: true });
}

export function replace(file: string, text: string, mode: number, recheck: () => void) {
  const temp = join(dirname(file), '.rnbox-' + randomUUID());
  create(temp, text);
  try {
    chmodSync(temp, mode);
    recheck();
    renameSync(temp, file);
  } finally {
    if (exists(temp)) unlinkSync(temp);
  }
}

export class Store {
  readonly home = appHome();
  readonly work = join(this.home, 'skills');
  readonly path: string;
  constructor(readonly root: string) {
    this.path = join(this.work, key(root));
  }

  exclusive<T>(action: () => T, preview: boolean) {
    // Never install a project skill into the user's global skills directory.
    check(!exists(homedir()) || this.root !== realpathSync(homedir()));
    // Canonicalize the OS temp prefix, reject a redirected private directory.
    const home = join(realpathSync(dirname(this.home)), this.home.slice(dirname(this.home).length));
    check(home !== this.root && !home.startsWith(this.root + '/') && !repository(home));
    for (const path of [this.home, this.work]) {
      if (preview) privatePath(path);
      else directory(path);
    }
    // Preview never publishes a lock or a registry. Apply rechecks under the lock.
    if (preview) return action();
    // One stable lock per canonical project serializes edits across different homes.
    const shared = '/tmp/rnbox-setup-' + process.getuid!();
    directory(shared);
    const lock = join(shared, key(this.root) + '.lock');
    if (!exists(lock)) {
      try { create(lock, ''); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    }
    check(privatePath(lock, true));
    for (const suffix of ['-journal', '-shm', '-wal']) check(!exists(lock + suffix));
    const db = new DatabaseSync(lock, { timeout: 0 });
    try {
      try { db.exec('PRAGMA trusted_schema=OFF; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE'); }
      catch { throw new SetupError('BUSY', 'Check whether another setup operation has finished.'); }
      return action();
    } finally { db.close(); }
  }
}

export function prune(root: string, dirs: { path: string; dev: string; ino: string }[]) {
  for (const dir of dirs.slice().reverse()) {
    const path = join(root, dir.path);
    if (!exists(path)) continue;
    const stat = lstatSync(path, { bigint: true });
    if (String(stat.dev) !== dir.dev || String(stat.ino) !== dir.ino) continue;
    check(realpathSync(path) === path && stat.isDirectory(), dir.path);
    try { rmdirSync(path); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw e; }
  }
}
