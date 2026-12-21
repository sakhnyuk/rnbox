import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { appHome, installationDirectory, installations, key, readConnection } from '../app/registry.js';
import { check, exists, hash, inspectFile, journal, overlap, SetupError, type Journal } from './changes.js';

function repository(path: string) {
  for (let dir = path; ; dir = dirname(dir)) {
    if (exists(join(dir, '.git'))) return dir;
    if (dir === dirname(dir)) return;
  }
}

// Check the actual index of this checkout, including a path deleted only in the worktree.
export function protect(root: string, path: string, requireIgnored: boolean) {
  const repo = repository(root);
  check(repository(dirname(join(root, path))) === repo, path);
  if (!repo) {
    for (let dir = dirname(join(root, path)); dir !== root; dir = dirname(dir))
      check(!exists(join(dir, '.gitignore')), path);
    return;
  }
  function git(args: string[]) {
    return spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args, '--', path], {
      cwd: root, timeout: 5000, env: { PATH: process.env.PATH, HOME: process.env.HOME },
    });
  }
  const tracked = git(['ls-files', '--cached', '-z']);
  check(tracked.status === 0 && !tracked.stdout.length, path);
  if (requireIgnored) check(git(['check-ignore', '--quiet']).status === 0, path);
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
  readonly base = join(this.home, 'embedded');
  readonly work = join(this.base, 'setup');
  readonly path: string;
  constructor(readonly root: string) {
    this.path = join(this.work, key(root) + '.json');
  }

  async exclusive<T>(action: (state: Journal | undefined) => Promise<T>, options: { meta?: boolean, preview?: boolean } = {}) {
    // Never install a project skill into the user's global skills directory.
    check(!exists(homedir()) || this.root !== realpathSync(homedir()));
    // Canonicalize the OS temp prefix, reject a redirected private directory.
    const home = join(realpathSync(dirname(this.home)), this.home.slice(dirname(this.home).length));
    check(home !== this.root && !home.startsWith(this.root + '/') && !repository(home));
    for (const path of [this.home, this.base, this.work]) {
      if (options.preview) privatePath(path);
      else directory(path);
    }
    const run = () => {
      if (!options.meta && privatePath(this.path + '.pending', true)) pendingMeta();
      const state = privatePath(this.path, true) ? journal.parse(JSON.parse(readFileSync(this.path, 'utf8'))) : undefined;
      if (state) check(state.installation.projectRoot === this.root);
      return action(state);
    };
    // Preview never publishes a lock or a registry. Apply rechecks under the lock.
    if (options.preview) return run();
    // Serialize different RNBOX_HOME values too. Keep one stable inode per
    // canonical project, just like the listener's per-installation lock.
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
      return await run();
    } finally { db.close(); }
  }

  available(id?: string) {
    for (const item of installations(this.home)) {
      check(id !== item.installationId);
      const root = item.projectRoot;
      if (root === this.root || (exists(root) && realpathSync(root) === this.root)) overlap();
    }
  }

  // Validate the entire directory before undoing even the first project edit.
  // A crash may leave only a prefix during creation or a suffix during discard.
  checkRecord(state: Journal, path: string, complete: boolean) {
    if (!privatePath(path)) {
      check(!complete);
      return;
    }
    const names = readdirSync(path);
    // The installer always writes installation first and unlinks connection first.
    check(!names.includes('connection.json') || names.includes('installation.json'));
    check(names.every(name => name === 'installation.json' || name === 'connection.json'));
    for (const name of ['installation.json', 'connection.json']) {
      const file = join(path, name);
      if (!privatePath(file, true)) {
        check(!complete);
        continue;
      }
      check(lstatSync(file).size <= 65536);
      const raw = readFileSync(file, 'utf8');
      check(name === 'connection.json' ? hash(raw) === state.connectionHash : raw === JSON.stringify(state.installation));
    }
  }

  publish(state: Journal) {
    this.available(state.installation.installationId);
    this.checkRecord(state, this.stage(state), true);
    const path = this.record(state);
    directory(dirname(path));
    check(!exists(path));
    renameSync(this.stage(state), path);
  }

  registration(state: Journal) {
    const { installationId } = state.installation;
    check(state.pending === state.files.length && !Object.keys(state.restored).length &&
      !exists(this.stage(state)) && !exists(this.stage(state) + '.dir') && !exists(this.stage(state) + '.skill-stage'));
    const items = installations(this.home).filter(i => i.projectRoot === this.root);
    check(items.length === 1 && isDeepStrictEqual(items[0], state.installation));
    this.checkRecord(state, this.record(state), true);
    const connection = readConnection(installationId, this.home);
    check(connection.port === state.port && hash(JSON.stringify(connection)) === state.connectionHash);
  }

  save(state: Journal) {
    const data = JSON.stringify(journal.parse(state));
    replace(this.path, data, 0o600, () => { privatePath(this.path, true); });
  }

  stage(state: Journal) { return join(this.work, state.installation.installationId); }
  record(state: Journal) { return join(installationDirectory(this.home), state.installation.installationId); }

  // Record inode ownership before publication. If interrupted after mkdir,
  // only a private, uniquely named staging directory can be left behind.
  publishDirectory(state: Journal, path: string) {
    const stage = this.stage(state) + '.dir';
    mkdirSync(stage, { mode: 0o700 });
    const info = lstatSync(stage, { bigint: true });
    state.directories.push({ path, dev: String(info.dev), ino: String(info.ino) });
    this.save(state);
    check(inspectFile(this.root, path) === null, path);
    renameSync(stage, join(this.root, path));
  }

  discard(state: Journal) {
    const dir = this.stage(state) + '.dir';
    if (privatePath(dir)) rmdirSync(dir);
    const stage = this.stage(state);
    if (privatePath(stage)) {
      for (const name of ['connection.json', 'installation.json']) {
        const file = join(stage, name);
        if (privatePath(file, true)) {
          const raw = readFileSync(file, 'utf8');
          check(name === 'connection.json' ? hash(raw) === state.connectionHash : raw === JSON.stringify(state.installation));
          unlinkSync(file);
        }
      }
      rmdirSync(stage);
    }
    for (const suffix of ['.skill', '.skill-v1']) {
      const file = this.stage(state) + suffix;
      if (privatePath(file, true)) unlinkSync(file);
    }
    check(privatePath(this.path, true));
    unlinkSync(this.path);
  }
}

export function prune(root: string, dirs: Journal['directories']) {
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

function pendingMeta(): never {
  throw new SetupError('META_PENDING', 'Finish the interrupted skills meta operation with the original apply or remove command.');
}
