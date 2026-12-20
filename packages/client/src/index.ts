import { listenV2 } from './channel.js';
import type { Channel, Config, ConfigV3, ConfigV4 } from './embedded.js';
import type { IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import * as wire from './protocol.js';
import type { Connection, Hello, Reference, Snapshot } from './protocol.js';
export type { Connection, Hello, Reference, Snapshot } from './protocol.js';

export class EmbeddedError extends Error {
  constructor(readonly code: string) { super(code); }
}

export function select(tree: Snapshot, testID: string): Reference {
  const matches = tree.nodes.filter(node => node.testID === testID);
  if (matches.length > 1) throw new EmbeddedError('AMBIGUOUS');
  const node = matches[0];
  if (!node) throw new EmbeddedError('NOT_FOUND');
  return {runtime: tree.runtime, tag: node.tag, element: node.element, testID};
}

type Pending = { id: string; finish: (error?: string, value?: unknown) => void };
type Peer = { socket: WebSocket; hello: Hello; pending?: Pending };
export interface EmbeddedClient {
  ready(options?: { after?: string; timeoutMs?: number }): Promise<Hello>;
  inspect(): Promise<Snapshot>;
  waitFor(predicate: (tree: Snapshot) => boolean, timeoutMs?: number): Promise<Snapshot>;
  press(ref: Reference): Promise<void>;
  fill(ref: Reference, text: string): Promise<void>;
  owners(ref: Reference): Promise<z.infer<typeof wire.owners>>;
  close(): Promise<void>;
}

export { ipcChannel } from './channel.js';
// JSON.parse in the original experiment returns any. Keep that overload first.
export function listenEmbedded(config: Connection): Promise<EmbeddedClient>;
export function listenEmbedded(config: Config | ConfigV3 | ConfigV4): Promise<Channel>;
export async function listenEmbedded(config: Connection | Config | ConfigV3 | ConfigV4): Promise<EmbeddedClient | Channel> {
  if ('version' in config) return listenV2(config);
  const {port, token, serverToken} = wire.connection.parse(config);
  let peer: Peer | undefined;
  let closed = false;
  const server = new WebSocketServer({
    host: '127.0.0.1', port, path: '/embedded', maxPayload: 1024 * 1024,
    verifyClient: ({req}: {req: IncomingMessage}) => !closed && req.headers.origin === 'rnbox://embedded' &&
      req.headers.authorization === 'Bearer ' + token,
  });
  server.on('connection', socket => {
    socket.send(JSON.stringify({serverToken}));
    const timer = setTimeout(() => socket.terminate(), 3000);
    function detach() {
      clearTimeout(timer);
      if (peer?.socket !== socket) return;
      peer.pending?.finish('DISCONNECTED');
      peer = undefined;
    }
    socket.on('error', detach);
    socket.on('close', detach);
    socket.on('message', (data, binary) => {
      try {
        if (closed || binary) throw new Error();
        const message: unknown = JSON.parse(data.toString());
        if (peer?.socket !== socket) {
          if (peer) throw new Error();
          peer = {socket, hello: wire.hello.parse(message)};
          clearTimeout(timer);
          return;
        }
        const reply = wire.response.parse(message);
        if (peer.pending?.id !== reply.id) return;
        if (reply.ok) peer.pending.finish(undefined, reply.result);
        else peer.pending.finish(reply.code);
      } catch {
        if (peer?.socket === socket) peer.pending?.finish('BAD_RESPONSE');
        socket.terminate();
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', resolve);
  });

  function current() {
    if (closed) throw new EmbeddedError('CLOSED');
    if (!peer) throw new EmbeddedError('DISCONNECTED');
    return peer;
  }

  type WithoutID<T> = T extends unknown ? Omit<T, 'id'> : never;
  async function call<T>(body: WithoutID<z.infer<typeof wire.request>>, schema: z.ZodType<T>, timeoutMs = 5000): Promise<T> {
    const target = current();
    const message = wire.request.parse({ ...body, id: randomUUID() });
    if (!target.hello.capabilities.includes(message.op)) throw new EmbeddedError('UNSUPPORTED');
    if ('ref' in message && message.ref.runtime !== target.hello.runtime) throw new EmbeddedError('STALE_REF');
    if (target.pending) throw new EmbeddedError('BUSY');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish('TIMEOUT'), timeoutMs);
      function finish(code?: string, result?: unknown) {
        if (target.pending?.id !== message.id) return;
        clearTimeout(timer);
        delete target.pending;
        if (code) return reject(new EmbeddedError(code));
        const parsed = schema.safeParse(result);
        if (parsed.success) resolve(parsed.data);
        else reject(new EmbeddedError('BAD_RESPONSE'));
      }
      target.pending = { id: message.id, finish };
      target.socket.send(JSON.stringify(message), error => { if (error) finish('DISCONNECTED'); });
    });
  }

  async function inspect(timeoutMs?: number): Promise<Snapshot> {
    const {runtime} = current().hello;
    return {runtime, ...await call({op: 'inspect'}, wire.snapshot, timeoutMs)};
  }

  return {
    async ready({after, timeoutMs = 15000} = {}) {
      const end = performance.now() + timeoutMs;
      while (performance.now() < end) {
        if (closed) throw new EmbeddedError('CLOSED');
        if (peer && peer.hello.runtime !== after) return structuredClone(peer.hello);
        await sleep(25);
      }
      throw new EmbeddedError('TIMEOUT');
    },
    inspect,
    async waitFor(predicate, timeoutMs = 10000) {
      const target = current();
      const end = performance.now() + timeoutMs;
      while (performance.now() < end) {
        if (current() !== target) throw new EmbeddedError('DISCONNECTED');
        try {
          const tree = await inspect(Math.max(1, end - performance.now()));
          if (predicate(tree)) return tree;
        } catch (e) {
          if (!(e instanceof EmbeddedError && e.code === 'NO_ROOT')) throw e;
        }
        await sleep(100);
      }
      throw new EmbeddedError('TIMEOUT');
    },
    async press(ref) { await call({op: 'press', ref}, z.literal(true)); },
    async fill(ref, value) { await call({op: 'fill', ref, value}, z.literal(true)); },
    async owners(ref) {
      const result = await call({op: 'owners', ref}, wire.owners);
      if (result.owners[0]?.tag !== ref.tag) throw new EmbeddedError('BAD_RESPONSE');
      return result;
    },
    async close() {
      if (closed) return;
      closed = true;
      peer?.pending?.finish('CLOSED');
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
export * from './app.js';
export * from './network.js';
