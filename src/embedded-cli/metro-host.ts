import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { isDeepStrictEqual as equal } from 'node:util';
import { AppError } from '@rnbox/client';
import { createRequire } from 'node:module';
import { isWrite, directAction, networkLimits, type InspectorResult } from '@rnbox/client/embedded';
import { publish } from '@rnbox/client/session-channel';
import * as wire from '@rnbox/client/session';

const release = createRequire(import.meta.url)('../../../package.json').version;

type Call = Extract<wire.LocalRequest, { op: 'call' }>;
type Response = Extract<wire.AppMessage, { type: 'response' }>;

function closed(res: ServerResponse) {
  return res.destroyed || res.closed || res.req.socket.destroyed;
}

class Peer {
  ready?: wire.Target;
  private lease = setTimeout(() => this.disconnect(), 30000).unref();
  private poller: ServerResponse | undefined;
  private cancellation: string | undefined;
  private trace: { id: string; until: number; generation: number } | undefined;
  private actions = new Map<string, number>();
  private recent = new Set<string>();
  private pending: {
    id: string;
    sent: boolean;
    actionId?: string;
    call: Call;
    finish: (error?: string, response?: Response) => void;
  } | undefined;

  constructor(readonly hello: wire.Hello, readonly binding: wire.Binding, private remove: () => void) {}

  disconnect() {
    clearTimeout(this.lease);
    this.remove();
    const poll = this.poller;
    this.poller = undefined;
    if (poll && !poll.writableEnded && !closed(poll)) poll.writeHead(204).end();
    this.pending?.finish('DISCONNECTED');
  }

  private flush() {
    const res = this.poller;
    if (!res || res.writableEnded) return;
    if (closed(res)) return this.disconnect();
    const { binding } = this;
    const version = wire.version;
    if (this.cancellation) {
      const id = this.cancellation;
      this.cancellation = undefined;
      return json(res, { type: 'cancel', version, binding, id });
    }
    const pending = this.pending;
    if (!pending || pending.sent) return;
    const { id, call } = pending;
    const timeoutMs = call.deadline - Date.now();
    if (timeoutMs <= 0) return pending.finish('TIMEOUT');
    pending.sent = true;
    const { command } = call;
    const remainingMs = this.trace && Math.min(timeoutMs, this.trace.until - Date.now());
    const correlation = this.ready?.networkInspector?.extensions?.correlation;
    if (command.op === 'press' && this.trace && remainingMs && remainingMs > 0 &&
        correlation?.ready && correlation.measures.includes('press')) {
      const actionId = pending.actionId = randomUUID();
      const ticket = { traceId: this.trace.id, actionId, nonce: randomUUID(), remainingMs };
      return json(res, { type: 'request', version, binding, id, timeoutMs, command: { ...command, ticket } });
    }
    json(res, { type: 'request', version, binding, id, timeoutMs, command });
  }

  call(call: Call, signal: AbortSignal) {
    if (!this.ready) throw new AppError('STALE_TARGET');
    wire.checkCommand(this.ready, call.command);
    if (this.pending) throw new AppError('SESSION_BUSY');
    return new Promise<unknown>((resolve, reject) => {
      const { id } = call;
      if (this.recent.has(id)) return reject(new AppError('INVALID_REQUEST'));
      this.recent.add(id);
      if (this.recent.size > 1024) this.recent.delete(this.recent.values().next().value!);
      const started = Date.now();
      const abort = () => finish('CANCELLED');
      const timer = setTimeout(() => finish('TIMEOUT'), call.deadline - Date.now());
      const finish = (error?: string, response?: Response) => {
        if (this.pending?.id !== id) return;
        const { sent, actionId } = this.pending;
        this.pending = undefined;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        const write = isWrite(call.command);
        const bad = (code: string) => reject(new AppError(code, sent && write ? 'unknown' : 'rejected'));
        if (!response) {
          if (sent) { this.cancellation = id; this.flush(); }
          return bad(error!);
        }
        if (!response.ok) {
          if (!write && response.outcome === 'unknown') return bad('BAD_RESPONSE');
          return reject(new AppError(response.code, response.outcome));
        }
        try {
          const q = call.command;
          const result = wire.checkResult(this.ready!, q, response.result, id);
          if (q.op === 'networkInspector') {
            const data = result as InspectorResult;
            if (q.action === 'start' && data.action === 'start' && q.extensions.includes('correlation'))
              this.trace = { id, generation: data.generation, until: started + (q.durationMs ?? networkLimits.defaultDurationMs) };
            if (data.action === 'stop' && data.traceId === this.trace?.id) this.trace = undefined;
            if (data.action === 'get') {
              const linked = directAction(data.sections.correlation);
              if (linked && this.actions.get(linked) !== data.generation) return bad('BAD_RESPONSE');
            }
          }
          if (q.op === 'press' && 'nativeConfirmed' in result && 'actionId' in result && result.actionId) {
            if (!this.trace || actionId !== result.actionId || result.nativeConfirmed !== 'yes' ||
                result.handlerDelivered !== 'yes') return bad('BAD_RESPONSE');
            this.actions.set(actionId, this.trace.generation);
            if (this.actions.size > 1024) this.actions.delete(this.actions.keys().next().value!);
          }
          if ((q.op === 'network' && q.mode === 'clear') || (q.op === 'networkInspector' && q.action === 'clear')) {
            this.actions.clear();
            this.trace = undefined;
          }
          resolve(result);
        }
        catch { bad('BAD_RESPONSE'); }
      };
      this.pending = { id, call, sent: false, finish };
      signal.addEventListener('abort', abort, { once: true });
      this.flush();
    });
  }

  receive(frame: Exclude<wire.AppMessage, wire.Hello>, res: ServerResponse, size: number) {
    if (frame.type === 'disconnect') this.disconnect();
    else if (frame.type === 'ready') {
      const { platform, appId } = this.hello;
      this.ready = wire.target.parse({ ...frame, platform, appId });
      if (this.pending) {
        try { wire.checkCommand(this.ready, this.pending.call.command); }
        catch { this.pending.finish('UNAVAILABLE'); }
      }
    } else if (frame.type === 'response') {
      const p = this.pending;
      if (!p?.sent || p.id !== frame.id) return res.writeHead(409).end();
      if (size > wire.replyLimit(p.call)) {
        p.finish('TOO_LARGE');
        return res.writeHead(413).end();
      }
      if (p.call.deadline <= Date.now()) {
        p.finish('TIMEOUT');
        return res.writeHead(409).end();
      }
      p.finish(undefined, frame);
    } else {
      if (!this.ready || this.poller) return res.writeHead(409).end();
      if (closed(res)) return this.disconnect();
      const timer = setTimeout(() => {
        if (this.poller !== res || res.writableEnded) return;
        if (closed(res)) return this.disconnect();
        res.writeHead(204).end();
      }, 10000).unref();
      const clear = () => {
        clearTimeout(timer);
        if (this.poller === res) this.poller = undefined;
      };
      this.lease.refresh();
      this.poller = res;
      res.once('finish', clear);
      res.once('close', () => {
        if (this.poller === res && !res.writableFinished) this.disconnect();
        clear();
      });
      this.flush();
      return;
    }
    if (frame.type !== 'disconnect') this.lease.refresh();
    res.writeHead(204).end();
  }
}

class Hub {
  private peers = new Map<string, Peer>();
  private ids = new Map<string, string>();
  private ipc: Promise<() => void> | undefined;
  private closed = false;

  constructor(private projectId: string, server: Server) {
    server.once('close', () => {
      this.closed = true;
      for (const peer of this.peers.values()) peer.disconnect();
      void this.ipc?.then(close => close(), () => {});
    });
  }

  private get(binding: wire.Binding) {
    const peer = this.peers.get(binding.targetId);
    if (peer && equal(peer.binding, binding)) return peer;
  }

  private async dispatch(q: wire.LocalRequest, signal: AbortSignal) {
    if (q.op === 'list') return [...this.peers.values()].flatMap(p => p.ready ?? []);
    const peer = this.get(q.binding);
    if (!peer?.ready) throw new AppError('STALE_TARGET');
    return q.op === 'status' ? peer.ready : peer.call(q, signal);
  }

  async handle(frame: wire.AppMessage, res: ServerResponse, emulator: boolean, size: number) {
    if (frame.type !== 'hello') {
      const peer = this.get(frame.binding);
      if (!peer || (emulator && peer.hello.platform !== 'android')) return res.writeHead(409).end();
      return peer.receive(frame, res, size);
    }
    if (frame.projectId !== this.projectId || (emulator && frame.platform !== 'android'))
      return res.writeHead(403).end();
    if (release !== wire.release || frame.packageVersion !== wire.release || frame.probeVersion !== wire.release)
      return res.writeHead(426).end();
    this.ipc ??= publish(this.projectId, this.dispatch.bind(this)).catch(error => {
      this.ipc = undefined;
      throw error;
    });
    await this.ipc;
    if (this.closed || res.destroyed) return;
    const key = JSON.stringify([frame.platform, frame.appId, frame.instanceId]);
    const targetId = this.ids.get(key) ?? randomUUID();
    const prior = this.peers.get(targetId);
    if (!prior && this.peers.size >= wire.maxTargets) return res.writeHead(503).end();
    prior?.disconnect();
    this.ids.set(key, targetId);
    if (this.ids.size > 128) {
      for (const [old, id] of this.ids) {
        if (!this.peers.has(id) && old !== key) { this.ids.delete(old); break; }
      }
    }
    const binding = { projectId: this.projectId, targetId, runtime: frame.runtime, connectionId: randomUUID() };
    this.peers.set(targetId, new Peer(frame, binding, () => this.peers.delete(targetId)));
    json(res, { type: 'connected', version: wire.version, binding });
  }
}

function json(res: ServerResponse, message: wire.HostMessage) {
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(message));
}

function local(req: IncomingMessage) {
  const { remoteAddress, localPort } = req.socket;
  if (!remoteAddress || !['127.0.0.1','::1','::ffff:127.0.0.1'].includes(remoteAddress) || !localPort) return false;
  const headers = req.headersDistinct;
  if (Object.keys(headers).some(key => /^(origin$|referer$|sec-fetch-|forwarded$|x-forwarded|x-original-|x-rewrite-|x-real-ip$|via$|proxy-|cookie$|authorization$|content-encoding$|transfer-encoding$)/.test(key)))
    return false;
  if (['host','content-type','content-length','x-rnbox-native'].some(k => headers[k]?.length !== 1)) return false;
  const host = req.headers.host;
  return ['localhost','127.0.0.1','[::1]','10.0.2.2'].some(h => host === h + ':' + localPort) &&
    req.headers['x-rnbox-native'] === '7' && req.headers['content-type'] === 'application/json';
}

export function metroHost(root: string) {
  const projectId = wire.checkout(root);
  const hubs = new WeakMap<Server, Hub>();
  let active = 0;
  return async (req: IncomingMessage & { originalUrl?: string }, res: ServerResponse) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.removeHeader('Access-Control-Allow-Origin');
    const deny = (status: number) => res.writeHead(status, { Connection: 'close' }).end();
    const { server } = req.socket as typeof req.socket & { server?: Server };
    if (!server || req.url !== '/__rnbox/v7' || (req.originalUrl ?? req.url) !== req.url ||
        req.method !== 'POST' || !local(req)) return deny(403);
    const length = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(length) || length < 1 || length > wire.maxBytes) return deny(413);
    if (active >= 64) return deny(503);
    active++;
    const timer = setTimeout(() => req.destroy(), 5000).unref();
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      clearTimeout(timer);
      if (!server.listening) return deny(503);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
      const data = JSON.parse(text);
      if (data?.version !== wire.version) return deny(426);
      const frame = wire.appMessage.safeParse(data);
      if (!frame.success) return deny(400);
      // A complete, validated poll can identify a lost peer even if the socket already closed.
      if (frame.data.type !== 'poll' && res.destroyed) return;
      let hub = hubs.get(server);
      if (!hub) {
        hub = new Hub(projectId, server);
        hubs.set(server, hub);
        server.once('close', () => hubs.delete(server));
      }
      await hub.handle(frame.data, res, req.headers.host!.startsWith('10.0.2.2:'), length);
    } catch {
      if (!res.headersSent && !res.destroyed) deny(400);
    } finally {
      clearTimeout(timer);
      active--;
    }
  };
}
