import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { digest, inside, tree } from './files.js';
import { hostAppId } from './hosts.js';
import { buildKey } from './inputs.js';
import { nativeProblem } from './diagnostics.js';
import type { Artifact, Inputs, Project } from './types.js';

const hash = /^[a-f0-9]{64}$/;
const product = z.strictObject({
  appId: z.enum(Object.values(hostAppId)), relativePath: z.string().regex(/^[\w.-]+\.(apk|app)$/),
});
const metadata = product.extend({
  inputs: z.record(z.string(), z.string()),
  sha256: z.string().regex(hash), bytes: z.int().positive(),
}).refine(({ inputs, appId }) => {
  const host = inputs.host ?? 'managed'; // Pre-selection cache entries.
  return (host === 'managed' || host === 'injected') && appId === hostAppId[host];
}, 'The application ID does not match the host mode');
type Entry = z.infer<typeof metadata>;

function directory(path: string) {
  mkdirSync(path, { mode: 0o700, recursive: true });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o077)) {
    throw new Error('Cache requires a private directory with mode 0700 — ' + path);
  }
  return realpathSync.native(path);
}

export function cacheRoot(home = process.env.RNBOX_HOME || join(homedir(), '.rnbox'), project?: Project) {
  if (project) {
    // Reject recursive staging even when a parent of RNBOX_HOME aliases the app.
    let parent = resolve(home, 'builds');
    while (!existsSync(parent)) parent = dirname(parent);
    if (inside(project.root, realpathSync.native(parent))) {
      throw nativeProblem(project.platform, 'BUILD_FAILED', 'The build cache is inside the app',
        'Set RNBOX_HOME to a separate directory outside the app.');
    }
  }
  const root = directory(resolve(home, 'builds'));
  directory(join(root, 'locks'));
  return root;
}

// SQLite provides crash-safe cross-process locks. Never unlink a lock while there may be waiters.
// Short operations serialize per key. Daemons hold shared read locks on a separate lifetime lock.
function lock(root: string, id: string, shared = false) {
  const db = new DatabaseSync(join(root, 'locks', digest(id)));
  try {
    db.exec(shared ? 'BEGIN; SELECT * FROM sqlite_schema' : 'BEGIN EXCLUSIVE');
    return () => db.close();
  } catch (error) {
    db.close();
    if (error instanceof Error && 'errcode' in error && error.errcode === 5) return;
    throw error;
  }
}

export function hold(root: string, key: string, device: string) {
  // Different RNBOX_HOME values still address the same emulator.
  const devices = directory(join('/tmp', 'rnbox-devices-' + process.getuid!()));
  directory(join(devices, 'locks'));
  const releaseDevice = lock(devices, 'device-' + device);
  if (!releaseDevice) throw new Error('RNBox is already running on this device');
  try {
    const release = holdBuild(root, key);
    return () => { release(); releaseDevice(); };
  } catch (error) {
    releaseDevice();
    throw error;
  }
}

export function holdBuild(root: string, key: string) {
  const release = lock(root, 'live-' + key, true);
  if (!release) throw new Error('Build busy');
  return release;
}

export function mismatch(root: string, key: string, inputs: Inputs) {
  const error = 'The native modules in this project are incompatible with the running host';
  try {
    const previous = read(join(root, key), key).inputs;
    return error + ' — ' + differences(previous, inputs).join(', ');
  } catch { return error + ' — buildKey ' + key + ' / ' + buildKey(inputs); }
}

function read(dir: string, key: string) {
  if (!lstatSync(dir).isDirectory() || !lstatSync(join(dir, 'manifest.json')).isFile()) {
    throw new Error('Invalid cache layout');
  }
  const entry = metadata.parse(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')));
  if (key !== buildKey(entry.inputs)) throw new Error('Build key mismatch');
  return entry;
}

export function cachedHost(root: string, key: string) {
  try {
    const { inputs } = read(join(root, key), key);
    return inputs.host === 'injected' ? 'injected' : 'managed';
  } catch { return undefined; }
}

function artifactPath(dir: string, entry: Artifact, platform: string) {
  const artifact = join(dir, entry.relativePath);
  const stat = lstatSync(artifact);
  const ios = platform === 'ios';
  if (ios ? !stat.isDirectory() || !artifact.endsWith('.app') : !stat.isFile() || !artifact.endsWith('.apk')) {
    throw new Error('Invalid artifact type');
  }
  return artifact;
}

function verify(dir: string, entry: Entry) {
  const actual = tree(artifactPath(dir, entry, entry.inputs.platform!));
  if (entry.sha256 !== actual.sha256 || entry.bytes !== actual.bytes) throw new Error('Artifact hash mismatch');
}

export function differences(previous: Inputs, next: Inputs) {
  return [...new Set([...Object.keys(previous), ...Object.keys(next)])].filter(k => previous[k] !== next[k]);
}

function miss(root: string, inputs: Inputs) {
  let last: Inputs | undefined;
  let latest = 0;
  for (const name of readdirSync(root).filter(n => hash.test(n))) {
    try {
      const dir = join(root, name);
      const entry = read(dir, name);
      const used = lstatSync(join(dir, 'manifest.json')).mtimeMs;
      if (entry.inputs.platform === inputs.platform && used > latest) {
        latest = used;
        last = entry.inputs;
      }
    } catch { /* incomplete or concurrently pruned entry */ }
  }
  return last ? 'Inputs changed — ' + differences(last, inputs).join(', ') : 'No build for this platform';
}

export interface BuildReport {
  platform: string;
  key: string;
  artifact: string;
  appId: string;
  bytes: number;
  cache: 'hit' | 'miss';
  reason: string;
  modules: Inputs;
}

type Produce = (workDir: string, outDir: string) => Promise<Artifact>;

export async function cached<T>(root: string, inputs: Inputs, produce: Produce,
  use: (report: BuildReport) => Promise<T>, signal?: AbortSignal) {
  const key = buildKey(inputs);
  const dir = join(root, key);
  const work = join(root, '.work-' + key);
  let release;
  while (!(release = lock(root, key))) await delay(150, undefined, { signal });
  try {
    signal?.throwIfAborted();
    const present = lstatSync(dir, { throwIfNoEntry: false });
    let entry: Entry | undefined;
    let reason = '';
    if (present) {
      try {
        const candidate = read(dir, key);
        verify(dir, candidate);
        entry = candidate;
      } catch { reason = 'Corrupt manifest or artifact'; }
    } else reason = miss(root, inputs);
    if (!entry) {
      const unlock = lock(root, 'live-' + key);
      if (!unlock) throw new Error(reason + '. The build is in use. Stop the host');
      try {
        await rm(work, { recursive: true, force: true });
        const out = directory(join(work, 'out'));
        const result = await produce(work, out);
        signal?.throwIfAborted();
        const candidate = product.parse(result);
        if (!lstatSync(out).isDirectory() || readdirSync(out).length !== 1) {
          throw new Error('The output directory must contain exactly one artifact');
        }
        const artifact = artifactPath(out, candidate, inputs.platform!);
        entry = metadata.parse({ ...candidate, inputs, ...tree(artifact) });
        writeFileSync(join(out, 'manifest.json'), JSON.stringify(entry), { flag: 'wx', mode: 0o600 });
        if (present) await rm(dir, { recursive: true, force: true });
        renameSync(out, dir);
      } finally {
        unlock();
        await rm(work, { recursive: true, force: true, maxRetries: 3 });
      }
    }
    const now = new Date();
    utimesSync(join(dir, 'manifest.json'), now, now);
    return await use({
      key, platform: inputs.platform!, artifact: join(dir, entry.relativePath), appId: entry.appId, bytes: entry.bytes,
      cache: reason ? 'miss' : 'hit', reason: reason || 'Hash and inputs match', modules: JSON.parse(inputs.modules!),
    });
  } finally { release(); }
}

export async function cacheEntries(root: string, prune: boolean) {
  const entries = [];
  // Staging and publication share a key lock, including after a builder crashes.
  for (const name of readdirSync(root)) {
    const staging = name.startsWith('.work-');
    const key = staging ? name.slice(6) : name;
    if (!hash.test(key)) continue;
    const dir = join(root, key);
    const release = lock(root, key);
    if (!release) {
      entries.push({ key, status: 'busy' });
      continue;
    }
    if (staging) {
      try {
        const work = join(root, name);
        if (!lstatSync(work, { throwIfNoEntry: false })?.isDirectory()) continue;
        if (prune) await rm(work, { recursive: true, force: true, maxRetries: 3 });
        entries.push({ key, status: prune ? 'removed' : 'incomplete' });
      } finally { release(); }
      continue;
    }
    const unlock = lock(root, 'live-' + key);
    try {
      let info;
      try {
        const entry = read(dir, key);
        verify(dir, entry);
        const lastUsed = lstatSync(join(dir, 'manifest.json')).mtime;
        info = { platform: entry.inputs.platform, host: entry.inputs.host ?? 'managed', bytes: entry.bytes, lastUsed, ageMs: Date.now() - lastUsed.getTime() };
      } catch { /* allow damaged entries to be pruned too */ }
      const remove = prune && !!unlock;
      if (remove) await rm(dir, { recursive: true, force: true });
      entries.push({ key, ...info, status: !unlock ? 'active' : remove ? 'removed' : info ? 'ready' : 'corrupt' });
    } finally { unlock?.(); release(); }
  }
  return entries;
}
