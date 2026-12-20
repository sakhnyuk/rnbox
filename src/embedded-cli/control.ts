import { randomUUID } from 'node:crypto';
import { lstatSync, unlinkSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { AppError, type Installation } from '@rnbox/client';
import * as wire from '@rnbox/client/embedded';
import { appHome, embeddedSocket } from '../app/registry.js';
import { withInstallation, type Address } from '../app/installation.js';
export { lookup, type ListenerTarget } from '../app/installation.js';

export function exclusive<T>(target: Address & { projectRoot?: string },
  work: (item: Installation, path: string, home: string) => Promise<T>): Promise<T> {
  const home = appHome();
  return withInstallation(home, target, item => work(item, embeddedSocket(item, home), home));
}

export function frame(socket: Socket, receive: (value: unknown) => void) {
  const chunks: Buffer[] = [];
  let length = 0;
  let done = false;
  socket.on('data', (chunk: Buffer) => {
    length += chunk.length;
    if (done || length > wire.maxBytes) return socket.destroy();
    chunks.push(chunk);
    const lf = chunk.indexOf(10);
    if (lf < 0) return;
    if (lf !== chunk.length - 1) return socket.destroy();
    done = true;
    try {
      const text = new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks));
      receive(JSON.parse(text));
    } catch { socket.destroy(); }
  });
}

function exchange(path: string, request: wire.AnyIpcRequest) {
  return new Promise<unknown>((resolve, reject) => {
    const socket = createConnection(path);
    let sent = false;
    function fail(code: string) {
      reject(new AppError(code, sent && request.op === 'stop' ? 'unknown' : 'rejected'));
      socket.destroy();
    }
    const timer = setTimeout(() => fail('TIMEOUT'), request.deadline - Date.now());
    socket.once('error', (e: NodeJS.ErrnoException) => {
      fail(!sent && (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') ? 'NO_LISTENER' : 'DISCONNECTED');
    });
    socket.once('close', () => { clearTimeout(timer); fail('DISCONNECTED'); });
    socket.once('connect', () => {
      if (Date.now() >= request.deadline) return fail('TIMEOUT');
      sent = true;
      socket.write(JSON.stringify(request) + '\n');
    });
    frame(socket, data => {
      const parsed = wire.response.safeParse(data);
      if (!parsed.success || parsed.data.id !== request.id) return fail('BAD_RESPONSE');
      const r = parsed.data;
      if (r.ok) resolve(r.result);
      else reject(new AppError(r.code, r.outcome));
      socket.destroy();
    });
  });
}

function base({ installationId, platform }: Address) {
  return { version: 1 as const, installationId, platform, id: randomUUID(), deadline: Date.now() + 3000 };
}

// Only the holder of the installation lock may reclaim a refused, unchanged socket.
export async function owner(path: string, item: Installation, stopping = false) {
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (!before) return;
  if (!before.isSocket() || before.uid !== process.getuid!() || before.nlink !== 1)
    throw new AppError('UNSAFE_STATE');
  try {
    const version = wire.bridgeVersion(item.policy);
    const legacy = await exchange(path, { ...base(item), op: 'status' }).catch(e => {
      if (e instanceof AppError && e.code === 'UNSUPPORTED') return null;
      throw e;
    });
    if ((legacy === null) !== (version === 4)) throw new AppError('VERSION_MISMATCH');
    const state = version === 4 ? wire.listenerStatusV4.safeParse(
      await exchange(path, { ...base(item), version: 4, op: 'status' })) : wire.listenerStatus.safeParse(legacy);
    if (!state.success) throw new AppError('BAD_RESPONSE');
    if (state.data.installationId !== item.installationId || state.data.platform !== item.platform)
      throw new AppError('STALE_TARGET');
    if (!stopping && version !== (state.data.bridgeVersion ?? 2))
      throw new AppError('VERSION_MISMATCH');
    return state.data.processId;
  } catch (e) {
    if (!(e instanceof AppError && e.code === 'NO_LISTENER')) throw e;
    const now = lstatSync(path, { throwIfNoEntry: false });
    if (!now) return;
    if (now.dev !== before.dev || now.ino !== before.ino || !now.isSocket() || now.uid !== before.uid)
      throw new AppError('UNSAFE_STATE');
    unlinkSync(path);
  }
}

export async function stop(item: Installation, path: string, expected?: string) {
  const processId = await owner(path, item, true);
  if (!processId) return { stopped: false };
  if (expected !== undefined && processId !== expected) throw new AppError('STALE_TARGET');
  const result = wire.stopped.safeParse(await exchange(path, { ...base(item), version: wire.bridgeVersion(item.policy) === 4 ? 4 : 1, op: 'stop', processId }));
  if (!result.success) throw new AppError('BAD_RESPONSE', 'unknown');
  return result.data;
}
