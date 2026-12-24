import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from 'node:fs';
import { get } from 'node:https';
import { dirname, isAbsolute, normalize } from 'node:path';
import { channelName, releaseManifest, type ReleaseManifest } from './evaluate.js';

export type Source = { address: string, channel: string };
export const stableSource = 'https://rnbox.dev/updates/stable.json';
export const limit = 64 * 1024;
export function source(env: NodeJS.ProcessEnv): Source | 'disabled' | 'unconfigured' {
  if (env.RNBOX_NO_UPDATE_CHECK === '1') return 'disabled';
  const channel = channelName.parse(env.RNBOX_UPDATE_CHANNEL ?? 'stable');
  const address = env.RNBOX_UPDATE_SOURCE ?? (channel === 'stable' ? stableSource : undefined);
  if (!address) return 'unconfigured';
  if (address.length > 2048 || /[\x00-\x1f\x7f]/.test(address)) throw Error();
  if (isAbsolute(address)) {
    if (normalize(address) !== address) throw Error();
  } else {
    const url = new URL(address);
    if (url.protocol !== 'https:' || url.username || url.password || /[?#\\]/.test(address) ||
      url.href !== address && url.href !== address + '/') throw Error();
  }
  return { address, channel };
}

export function verifyFile(s: Stats, privateFile: boolean) {
  if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid!() ||
      (privateFile ? (s.mode & 0o777) !== 0o600 : s.mode & 0o022)) throw Error();
}

export function verifyParent(path: string) {
  // Allow macOS system aliases (/var and /tmp), but no redirected subdirectories.
  const dir = dirname(path);
  const canonical = process.platform === 'darwin' ? dir.replace(/^\/(var|tmp)(?=\/|$)/, '/private/$1') : dir;
  if (realpathSync(dir) !== canonical) throw Error();
}

export function readLimited(path: string, privateFile: boolean) {
  verifyParent(path);
  const parent = lstatSync(dirname(path));
  if (!parent.isDirectory() || (parent.mode & 0o022)) throw Error();
  const original = lstatSync(path);
  verifyFile(original, privateFile);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    verifyFile(s, privateFile);
    if (original.ino !== s.ino || original.dev !== s.dev || s.size > limit) throw Error();
    const data = Buffer.alloc(s.size + 1);
    let used = 0;
    while (used < data.length) {
      const n = readSync(fd, data, used, data.length - used, null);
      if (!n) break;
      used += n;
    }
    if (used !== s.size) throw Error();
    return data.subarray(0, used);
  } finally { closeSync(fd); }
}

export function decode(bytes: Buffer): unknown {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

type Response = AsyncIterable<Uint8Array> & { statusCode?: number | undefined, destroy(): unknown };
export type Transport = (url: string, signal: AbortSignal) => Promise<Response>;
const request: Transport = (url, signal) => new Promise((resolve, reject) => {
  get(url, { signal, agent: false }, resolve).on('error', reject);
});

async function download(url: string, transport: Transport, signal: AbortSignal) {
  const response = await transport(url, signal);
  try {
    if (response.statusCode !== 200) throw Error();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.byteLength;
      if (size > limit) throw Error();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  } finally { response.destroy(); }
}

export async function fetchRelease({ address, channel }: Source, transport = request, timeout = 2500): Promise<ReleaseManifest> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const data = isAbsolute(address) ? readLimited(address, false) : await download(address, transport, controller.signal);
    const manifest = releaseManifest.parse(decode(data));
    if (manifest.channel !== channel) throw Error();
    return manifest;
  } finally { clearTimeout(timer); }
}
