import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { AppError } from './app.js';
import { isWrite } from './embedded.js';
import * as wire from './session.js';

const directory = () => '/tmp/rnbox-metro-' + process.getuid!();
function namespace(projectId: string) {
  const home = resolve(process.env.RNBOX_HOME ?? join(homedir(), '.rnbox'));
  return createHash('sha256').update(JSON.stringify([home, projectId])).digest('hex').slice(0, 32) + '-';
}
function sockets(create: boolean) {
  const dir = directory();
  if (create) {
    try { mkdirSync(dir, { mode: 0o700 }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  }
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o700)
    throw new AppError('UNSAFE_STATE');
  return dir;
}

function endpoint(path: string, projectId: string) {
  const dir = sockets(false);
  const prefix = join(directory(), namespace(projectId));
  if (!dir || !path.startsWith(prefix) || !/^[a-f0-9]{24}\.sock$/.test(path.slice(prefix.length)))
    throw new AppError('UNSAFE_STATE');
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) throw new AppError('DISCONNECTED');
  if (!stat.isSocket() || stat.nlink !== 1 || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0)
    throw new AppError('UNSAFE_STATE');
  return stat;
}

// One bounded JSON line in each direction. Never execute a second request on a socket.
function receive(socket: Socket, accept: (data: unknown) => void, limit = wire.maxBytes) {
  const chunks: Buffer[] = [];
  let size = 0;
  function read(chunk: Buffer) {
    size += chunk.length;
    const end = chunk.indexOf(10);
    if (size > limit + 1 || (end >= 0 && end !== chunk.length - 1)) return socket.destroy();
    chunks.push(chunk);
    if (end < 0) return;
    socket.off('data', read);
    try { accept(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))); }
    catch { socket.destroy(); }
  }
  socket.on('data', read);
}

export async function publish(projectId: string,
  dispatch: (q: wire.LocalRequest, signal: AbortSignal) => Promise<unknown>) {
  const path = join(sockets(true)!, namespace(projectId) + randomUUID().replaceAll('-', '').slice(0, 24) + '.sock');
  const clients = new Set<Socket>();
  const server = createServer(socket => {
    clients.add(socket);
    const abort = new AbortController();
    socket.unref();
    const timer = setTimeout(() => socket.destroy(), 5000).unref();
    socket.on('error', () => socket.destroy());
    socket.once('close', () => { clearTimeout(timer); clients.delete(socket); abort.abort(); });
    receive(socket, data => {
      clearTimeout(timer);
      const q = wire.localRequest.parse(data);
      const ms = q.deadline - Date.now();
      if (q.projectId !== projectId || ms > 120000) return socket.destroy();
      socket.setTimeout(Math.max(0, ms) + 1000, () => socket.destroy());
      if (ms <= 0) return socket.end(JSON.stringify({ id: q.id, ok: false, code: 'TIMEOUT', outcome: 'rejected' }) + '\n');
      dispatch(q, abort.signal).then(result => {
        const line = JSON.stringify({ id: q.id, ok: true, result });
        if (Buffer.byteLength(line) > wire.replyLimit(q)) throw new AppError('TOO_LARGE',
          q.op === 'call' && isWrite(q.command) ? 'unknown' : 'rejected');
        socket.end(line + '\n');
      }).catch(e => {
        const { code, outcome } = e instanceof AppError ? e : new AppError('HOST_ERROR');
        socket.end(JSON.stringify({ id: q.id, ok: false, code, outcome }) + '\n');
      });
    });
  });
  server.maxConnections = 64;
  server.unref();
  const close = () => {
    for (const socket of clients) socket.destroy();
    server.close();
  };
  try {
    await new Promise<void>((done, fail) => {
      server.once('error', fail);
      server.listen(path, done);
    });
    chmodSync(path, 0o600);
    return close;
  } catch (error) { close(); throw error; }
}

async function exchange(path: string, q: wire.LocalRequest, signal?: AbortSignal) {
  const before = endpoint(path, q.projectId);
  const parsed = wire.localRequest.safeParse(q);
  if (!parsed.success) throw new AppError('INVALID_REQUEST');
  const line = JSON.stringify(parsed.data);
  if (Buffer.byteLength(line) > wire.maxBytes) throw new AppError('TOO_LARGE');
  if (signal?.aborted) throw new AppError('CANCELLED');
  return new Promise<unknown>((done, reject) => {
    const socket = createConnection(path);
    let sent = false;
    function fail(code: string) {
      socket.destroy();
      reject(new AppError(code, sent && q.op === 'call' && isWrite(q.command) ? 'unknown' : 'rejected'));
    }
    const timer = setTimeout(() => fail('TIMEOUT'), q.deadline - Date.now());
    const abort = () => fail('CANCELLED');
    signal?.addEventListener('abort', abort, { once: true });
    socket.once('close', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      fail('DISCONNECTED');
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (!sent && error.code === 'ECONNREFUSED') {
        try {
          const now = endpoint(path, q.projectId);
          if (before.ino === now.ino && before.dev === now.dev) unlinkSync(path);
        } catch { /* The endpoint may already be gone. */ }
      }
      fail(!sent && !['ECONNREFUSED', 'ENOENT'].includes(error.code ?? '') ? 'DISCOVERY_FAILED' : 'DISCONNECTED');
    });
    socket.once('connect', () => {
      try {
        const now = endpoint(path, q.projectId);
        if (before.ino !== now.ino || before.dev !== now.dev) return fail('STALE_TARGET');
        if (Date.now() >= q.deadline) return fail('TIMEOUT');
        sent = true;
        socket.write(line + '\n');
      } catch { fail('UNSAFE_STATE'); }
    });
    receive(socket, value => {
      const r = wire.localReply.safeParse(value);
      if (!r.success || r.data.id !== q.id) return fail('BAD_RESPONSE');
      if (r.data.ok) done(r.data.result);
      else reject(new AppError(r.data.code, r.data.outcome));
      socket.destroy();
    }, wire.replyLimit(q));
  });
}

export type Destination = { path: string; peer: wire.Target };

export async function discover(root: string): Promise<Destination[]> {
  const projectId = wire.checkout(root);
  const dir = sockets(false);
  if (!dir) return [];
  const prefix = namespace(projectId);
  const names = readdirSync(dir).filter(name => name.startsWith(prefix));
  const groups = await Promise.all(names.slice(0, 64).map(async name => {
    const path = join(dir, name);
    try {
      const result = await exchange(path, { op: 'list', projectId, version: wire.version,
        id: randomUUID(), deadline: Date.now() + 2000 });
      const list = wire.target.array().max(wire.maxTargets).safeParse(result);
      if (!list.success || list.data.some(p => p.binding.projectId !== projectId)) throw new AppError('BAD_RESPONSE');
      return list.data.map(peer => ({ path, peer }));
    } catch (e) {
      if (e instanceof AppError && e.code === 'DISCONNECTED') return [];
      throw e;
    }
  }));
  // Probe and retire dead endpoints even at the limit. Never select from an incomplete list.
  if (names.length > 64) throw new AppError('DISCOVERY_FAILED');
  return groups.flat();
}

export function select(items: Destination[], targetId?: string) {
  const matches = targetId === undefined ? items : items.filter(d => d.peer.binding.targetId === targetId);
  if (!matches.length) throw new AppError(targetId === undefined ? 'NO_TARGET' : 'STALE_TARGET');
  if (matches.length !== 1) throw new AppError('AMBIGUOUS_TARGET', 'rejected',
    matches.map(d => d.peer.binding.targetId), matches.map(({ peer }) => ({
      targetId: peer.binding.targetId, platform: peer.platform, appId: peer.appId,
    })));
  return matches[0]!;
}

export function metroChannel({ path, peer }: Destination) {
  const { binding } = peer;
  let live = peer;
  const base = (ms: number) => ({ projectId: binding.projectId, version: wire.version, binding,
    id: randomUUID(), deadline: Date.now() + ms } as const);
  return {
    async status(ms: number, signal?: AbortSignal) {
      const result = await exchange(path, { ...base(ms), op: 'status' }, signal);
      const current = wire.target.safeParse(result);
      if (!current.success || !equal(current.data.binding, binding) ||
          current.data.platform !== peer.platform || current.data.appId !== peer.appId) throw new AppError('STALE_TARGET');
      return live = current.data;
    },
    async call(command: Extract<wire.LocalRequest, { op: 'call' }>['command'], ms: number, signal?: AbortSignal) {
      const request = { ...base(ms), op: 'call' as const, command };
      if (!wire.localRequest.safeParse(request).success) throw new AppError('INVALID_REQUEST');
      wire.checkCommand(live, command);
      const result = await exchange(path, request, signal);
      try { return wire.checkResult(live, command, result, request.id); }
      catch { throw new AppError('BAD_RESPONSE', isWrite(command) ? 'unknown' : 'rejected'); }
    },
  };
}
