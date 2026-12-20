import { isDeepStrictEqual } from 'node:util';
import { NetworkSession, checkedResult, checkIntent } from './network-session.js';
import { networkLimits } from './network.js';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { createConnection, type Socket } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { AppError, type Installation } from './app.js';
import * as wire from './embedded.js';
import type { Channel, Command, Peer, Reply } from './embedded.js';

export function checkPeer(item: Installation, peer: Peer) {
  const p = item.policy;
  if (wire.bridgeVersion(p) !== peer.version)
    throw new AppError('VERSION_MISMATCH');
  if (peer.version !== 2 && !isDeepStrictEqual(p, peer.policy)) throw new AppError('STALE_TARGET');
  if (
    peer.platform !== item.platform ||
    peer.installationId !== item.installationId ||
    p.testData !== peer.policy.testData ||
    p.capabilities.length !== peer.policy.capabilities.length ||
    !peer.policy.capabilities.every((op) => p.capabilities.includes(op))
  )
    throw new AppError('STALE_TARGET');
  return peer;
}
function parseResult<K extends Command['op']>(peer: Peer, q: Command & { op: K }, result: unknown): Reply[K] {
  const checked = wire.reply[q.op].safeParse(result);
  if (!checked.success) throw new AppError('BAD_RESPONSE', wire.isWrite(q) ? 'unknown' : 'rejected');
  if (
    q.op === 'inspect' &&
    !peer.policy.testData &&
    (checked.data as Reply['inspect']).nodes.some((n) => n.text !== undefined || n.value !== undefined)
  )
    throw new AppError('BAD_RESPONSE');
  if (
    q.op === 'owners' &&
    (!('ref' in q) || !q.ref?.tag || (checked.data as Reply['owners']).owners[0]?.tag !== q.ref.tag)
  )
    throw new AppError('BAD_RESPONSE');
  if ((q.op === 'logs' || q.op === 'errors') && ('since' in q || 'historyId' in q)) {
    const page = checked.data as Reply['logs'];
    if (
      (q.historyId && q.historyId !== page.historyId) ||
      page.nextCursor < (q.since ?? 0) ||
      page.events.some((e) => e.seq <= (q.since ?? 0))
    )
      throw new AppError('BAD_RESPONSE');
  }
  if (q.op === 'react') wire.projectReact(checked.data as Reply['react']);
  if (q.op === 'network') wire.projectNetwork(checked.data as Reply['network']);
  if (q.op === 'profile') wire.projectProfile(checked.data as Reply['profile']);
  return checked.data as Reply[K];
}
function validate(peer: Peer, q: Command, ms: number) {
  if (!wire.command.safeParse(q).success || !Number.isInteger(ms) || ms < 1 || ms > 120000)
    throw new AppError('INVALID_REQUEST');
  if (!peer.capabilities.includes(q.op)) throw new AppError('UNSUPPORTED');
  if ('ref' in q && q.ref && q.ref.runtime !== peer.runtime) throw new AppError('STALE_REF');
}
function unwrap(r: wire.Response | wire.InspectorResponseV4) {
  if (!r.ok) throw new AppError(r.code, r.outcome);
  return r.result;
}
type InFlight = { drained?: PromiseWithResolvers<void> };
type Pending = InFlight & {
  id: string; inspector: boolean; reading: boolean; waiting?: boolean;
  finish: (code?: string, r?: unknown) => void;
};

// A temporary owner has one chance to clear on close. Wait for the current transport
// slot before dispatch, without cancelling an unrelated call or replaying a mutation.
async function drain(slot: InFlight, ms: number, signal?: AbortSignal) {
  const deadline = performance.now() + ms;
  const done = slot.drained ??= Promise.withResolvers<void>();
  let timer: NodeJS.Timeout | undefined;
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(new AppError('ABORTED'));
  if (signal?.aborted) throw new AppError('ABORTED');
  signal?.addEventListener('abort', abort, { once: true });
  try {
    timer = setTimeout(() => aborted.reject(new AppError('TIMEOUT')), ms);
    await Promise.race([done.promise, aborted.promise]);
    const left = Math.floor(deadline - performance.now());
    if (left < 1) throw new AppError('TIMEOUT');
    return left;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export async function listenV2(input: wire.Config | wire.ConfigV3 | wire.ConfigV4): Promise<Channel> {
  const parsed = wire.listenerConfig.safeParse(input);
  if (!parsed.success) throw new AppError('INVALID_OPTIONS');
  const { connection: c, installation: item, version } = parsed.data;
  type Target = { socket: WebSocket; peer: Peer; pending?: Pending; session: NetworkSession };
  let current: Target | undefined;
  let closing: Promise<void> | undefined;
  // Own the HTTP listener so shutdown can also reach incomplete upgrades.
  const http = createServer((_req, res) => {
    const body = 'Upgrade Required';
    res.writeHead(426, {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Content-Type': 'text/plain', 'Content-Length': body.length,
    });
    res.end(body);
  });
  http.listen(c.port, '127.0.0.1');
  await once(http, 'listening');
  const server = new WebSocketServer({
    server: http,
    path: '/embedded',
    maxPayload: wire.maxBytes,
    verifyClient: ({ req }: { req: IncomingMessage }) =>
      !closing && req.headers.origin === 'rnbox://embedded' && req.headers.authorization === 'Bearer ' + c.token,
  });
  server.on('connection', (socket) => {
    const timer = setTimeout(() => socket.terminate(), 3000);
    const detach = () => {
      clearTimeout(timer);
      if (current?.socket !== socket) return;
      current.session.reset();
      current.pending?.finish('DISCONNECTED');
      current = undefined;
    };
    socket.on('close', detach);
    socket.on('error', detach);
    socket.send(JSON.stringify({ serverToken: c.serverToken, version }));
    socket.on('message', (data, binary) => {
      try {
        if (binary || closing) throw new Error();
        const message: unknown = JSON.parse(data.toString());
        if (current?.socket !== socket) {
          if (current) throw new Error();
          const hello = (version === 4 ? wire.helloV4 : version === 3 ? wire.helloV3 : wire.hello).parse(message);
          current = { socket, session: new NetworkSession(), peer: checkPeer(item, { ...hello, connectionId: randomUUID() }) };
          clearTimeout(timer);
          return;
        }
        // Preserve v2's strict envelope and its handling of unsolicited malformed replies.
        if (version === 2) wire.response.parse(message);
        if (!message || typeof message !== 'object' || !('id' in message)) throw new Error();
        if (current.pending && current.pending.id === message.id) {
          if (current.pending.inspector && Buffer.byteLength(data.toString()) + 1 > networkLimits.responseBytes)
            current.pending.finish('BAD_RESPONSE');
          else current.pending.finish(undefined, message);
        }
      } catch {
        if (current?.socket === socket) current.pending?.finish('BAD_RESPONSE');
        socket.terminate();
      }
    });
  });
  async function shutdown() {
    current?.session.reset();
    current?.pending?.finish('CLOSED');
    const stopped = Promise.all([once(http, 'close'), once(server, 'close')]);
    http.close();
    // closeAllConnections excludes sockets that have already upgraded.
    http.closeAllConnections();
    server.close();
    for (const socket of server.clients) socket.terminate();
    await stopped;
  }
  function active() {
    if (closing) throw new AppError('CLOSED');
    if (!current) throw new AppError('DISCONNECTED');
    return current;
  }
  function targetFor(expected: Peer) {
    const target = active();
    if (target.peer.connectionId !== expected.connectionId || target.peer.runtime !== expected.runtime ||
        target.peer.installationId !== expected.installationId || target.peer.platform !== expected.platform)
      throw new AppError('DISCONNECTED');
    if (target.pending) throw new AppError('BUSY');
    return target;
  }
  function send(target: Target, q: Command | wire.InspectorCommandV4 | (Command & {ticket: wire.ActionTicket}), ms: number, signal?: AbortSignal) {
    if (signal?.aborted) throw new AppError('ABORTED');
    const id = randomUUID();
    const frame = { id, timeoutMs: ms, command: q };
    const inspector = q.op === 'networkInspector';
    const write = inspector ? wire.inspectorWrite(q) : wire.isWrite(q);
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => finish('TIMEOUT'), ms);
      const abort = () => finish('ABORTED');
      function finish(code?: string, value?: unknown) {
        if (target.pending?.id !== id) return;
        target.pending.drained?.resolve();
        delete target.pending;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        const fail = (reason: string) => reject(new AppError(reason, write ? 'unknown' : 'rejected'));
        if (code) return fail(code);
        if (q.op === 'networkInspector') {
          if (!(version === 4 ? wire.validInspectorResponseV4({ ...frame, command: q }, value)
              : wire.validInspectorResponse({ ...frame, command: q as wire.InspectorCommand }, value))) return fail('BAD_RESPONSE');
          return accept(value as wire.InspectorResponseV4);
        }
        const r = wire.response.safeParse(value);
        if (!r.success) return fail('BAD_RESPONSE');
        accept(r.data);
      }
      function accept(r: wire.Response | wire.InspectorResponseV4) {
        if (!r.ok) reject(new AppError(r.code, r.outcome));
        else resolve(r.result);
      }
      target.pending = { id, inspector, reading: inspector && !write, finish };
      signal?.addEventListener('abort', abort, { once: true });
      target.socket.send(JSON.stringify(frame), e => { if (e) finish('DISCONNECTED'); });
    });
  }
  return {
    async status() { return structuredClone(active().peer); },
    async inspector(expected, owner, intent, ms, signal) {
      const slot = active().pending;
      if (slot && owner.kind === 'temporary' && intent.query.action === 'clear')
        ms = await drain(slot, ms, signal);
      const target = targetFor(expected);
      if (target.peer.version === 2) throw new AppError('UNSUPPORTED');
      const input = wire.inspectorIntentV4.safeParse(intent);
      const principal = wire.inspectorOwner.safeParse(owner);
      if (!input.success || !principal.success || !Number.isInteger(ms) || ms < 1 || ms > 120000)
        throw new AppError('INVALID_REQUEST');
      // Reject valid extension options as unsupported before narrowing to the V3 wire.
      if (target.peer.version === 3) {
        checkIntent(target.peer, input.data);
        if (!wire.inspectorIntent.safeParse(input.data).success) throw new AppError('INVALID_REQUEST');
      }
      return target.session.run(target.peer, principal.data, input.data, q => send(target, q, ms, signal));
    },
    async call<K extends Command['op']>(expected: Peer, q: Command & { op: K }, ms: number,
      owner?: wire.InspectorOwner, beforeSend?: () => void, waitSignal?: AbortSignal) {
      // Reserve one bounded wait behind an inspector read. Never retry an action.
      const slot = active().pending;
      if (slot?.reading && !slot.waiting && (q.op === 'inspect' || q.op === 'press' || q.op === 'fill')) {
        slot.waiting = true;
        try { ms = await drain(slot, ms, waitSignal); }
        finally { delete slot.waiting; }
      }
      // IPC can abandon a queued call. Already dispatched writes must settle independently.
      if (waitSignal?.aborted) throw new AppError('DISCONNECTED');
      const target = targetFor(expected);
      validate(target.peer, q, ms);
      beforeSend?.();
      if (target.peer.version === 4 && q.op === 'press' && owner) {
        const ticket = target.session.ticket(target.peer, wire.inspectorOwner.parse(owner), ms);
        if (ticket) {
          const result = wire.actionV4.safeParse(await send(target, { ...q, ticket }, ms));
          if (!result.success || result.data.actionId !== ticket.actionId) throw new AppError('BAD_RESPONSE', 'unknown');
          target.session.confirm(ticket, result.data.nativeConfirmed);
          return result.data as Reply[K];
        }
      }
      return parseResult<K>(target.peer, q, await send(target, q, ms));
    },
    close() { return closing ??= shutdown(); },
  };
}

export function ipcChannel(path: string, item: Installation): Channel {
  const version = wire.bridgeVersion(item.policy);
  const base = { version: version === 4 ? 4 as const : 1 as const, installationId: item.installationId, platform: item.platform };
  let verifiedV4: { dev: number; ino: number } | undefined;
  let closed = false;
  let pending: (InFlight & { socket: Socket }) | undefined;
  function endpoint() {
    let entry;
    try {
      entry = lstatSync(path, { throwIfNoEntry: false });
    } catch {
      throw new AppError('UNSAFE_STATE');
    }
    if (!entry) throw new AppError('NO_LISTENER');
    if (!entry.isSocket() || entry.uid !== process.getuid!() || entry.nlink !== 1)
      throw new AppError('UNSAFE_STATE');
    return entry;
  }
  function exchange(req: wire.AnyIpcRequest, signal?: AbortSignal) {
    if (signal?.aborted) throw new AppError('ABORTED');
    if (closed) throw new AppError('CLOSED');
    if (pending) throw new AppError('BUSY');
    const ms = req.deadline - Date.now();
    if (ms <= 0) throw new AppError('TIMEOUT');
    const data = JSON.stringify((req.version === 4 ? wire.ipcRequestV4 : wire.ipcRequest).parse(req)) + '\n';
    const before = endpoint();
    return new Promise<unknown>((resolve, reject) => {
      const socket = createConnection(path);
      pending = { socket };
      let sent = false;
      let buffer = '';
      let bytes = 0;
      const timer = setTimeout(() => finish('TIMEOUT'), ms);
      const abort = () => finish('ABORTED');
      signal?.addEventListener('abort', abort, { once: true });
      function finish(code?: string, reply?: wire.Response | wire.InspectorResponseV4) {
        signal?.removeEventListener('abort', abort);
        if (pending?.socket !== socket) return;
        pending.drained?.resolve();
        clearTimeout(timer);
        pending = undefined;
        socket.destroy();
        if (!reply) {
          const write = req.op === 'call' ? wire.isWrite(req.command) :
            req.op === 'inspector' && wire.inspectorWrite(req.intent.query);
          return reject(new AppError(code!, sent && write ? 'unknown' : 'rejected'));
        }
        try {
          resolve(unwrap(reply));
        } catch (e) {
          reject(e);
        }
      }
      socket.on('error', (error:NodeJS.ErrnoException) => {
        const missing = !sent && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED');
        finish(missing ? 'NO_LISTENER' : 'DISCONNECTED');
      });
      socket.on('close', () => finish(closed ? 'CLOSED' : 'DISCONNECTED'));
      socket.once('connect', () => {
        if (closed || Date.now() >= req.deadline) return finish(closed ? 'CLOSED' : 'TIMEOUT');
        // Each operation opens a new connection, even on a long-lived client.
        try {
          const now = endpoint();
          if (now.dev !== before.dev || now.ino !== before.ino) return finish('STALE_TARGET');
        } catch {
          return finish('UNSAFE_STATE');
        }
        sent = true;
        socket.write(data);
      });
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > (req.op === 'inspector' ? networkLimits.responseBytes : wire.maxBytes)) return finish('BAD_RESPONSE');
        buffer += chunk;
        if (!buffer.includes('\n')) return;
        try {
          if (buffer.indexOf('\n') !== buffer.length - 1) return finish('BAD_RESPONSE');
          const inspector = req.version === 4 ? wire.inspectorResponseV4 : wire.inspectorResponse;
          const r = (req.op === 'inspector' ? inspector : wire.response).parse(JSON.parse(buffer));
          if (r.id !== req.id) return finish('BAD_RESPONSE');
          finish(undefined, r);
        } catch {
          finish('BAD_RESPONSE');
        }
      });
    });
  }
  return {
    async inspector(expected, owner, intent, ms, signal) {
      if (expected.version === 2) throw new AppError('UNSUPPORTED');
      checkPeer(item, expected);
      checkIntent(expected, intent);
      if (pending && owner.kind === 'temporary' && intent.query.action === 'clear')
        ms = await drain(pending, ms, signal);
      const request = { ...base, id: randomUUID(), deadline: Date.now() + ms, op: 'inspector',
        connectionId: expected.connectionId, runtime: expected.runtime, owner, intent };
      const value = await exchange((version === 4 ? wire.ipcRequestV4 : wire.ipcRequest).parse(request), signal);
      return checkedResult(expected, intent, value);
    },
    async status(ms, signal) {
      const deadline = Date.now() + ms;
      const request = { ...base, op: 'status' as const, deadline, id: randomUUID() };
      const endpointId = version === 4 ? endpoint() : undefined;
      if (endpointId && (verifiedV4?.dev !== endpointId.dev || verifiedV4.ino !== endpointId.ino)) {
        try {
          await exchange({ ...request, version: 1, id: randomUUID() }, signal);
          throw new AppError('VERSION_MISMATCH');
        } catch (e) {
          if (!(e instanceof AppError && e.code === 'UNSUPPORTED')) throw e;
        }
      }
      const status = await exchange(request, signal).catch(e => {
        if (e instanceof AppError && e.code === 'UNSUPPORTED') throw new AppError('VERSION_MISMATCH');
        throw e;
      });
      const parsed = (version === 4 ? wire.listenerStatusV4 : wire.listenerStatus).safeParse(status);
      if (!parsed.success) throw new AppError('BAD_RESPONSE');
      if (parsed.data.installationId !== item.installationId || parsed.data.platform !== item.platform)
        throw new AppError('STALE_TARGET');
      if (version !== (parsed.data.bridgeVersion ?? 2)) throw new AppError('VERSION_MISMATCH');
      verifiedV4 = endpointId;
      if (!parsed.data.peer) throw new AppError('DISCONNECTED');
      return checkPeer(item, parsed.data.peer);
    },
    async call<K extends Command['op']>(expected: Peer, q: Command & { op: K }, ms: number,
      owner?: wire.InspectorOwner) {
      validate(checkPeer(item, expected), q, ms);
      const authorized = version === 4 && q.op === 'press' && owner;
      const value = await exchange({
        ...base, id: randomUUID(), op: 'call', deadline: Date.now() + ms,
        command: q, connectionId: expected.connectionId, runtime: expected.runtime,
        ...(authorized && { owner: authorized }),
      });
      if (authorized && expected.version === 4) {
        const ready = expected.networkInspector?.extensions.correlation;
        const result = wire.actionV4.safeParse(value);
        if (result.success && ready?.ready && ready.measures.includes('press')) return result.data as Reply[K];
      }
      return parseResult<K>(expected, q, value);
    },
    async close() {
      closed = true;
      pending?.socket.destroy();
    },
  };
}
