import { History } from './diagnostics/history.js';
import { MAX_DIAGNOSTIC_BYTES } from './diagnostics-protocol.js';
import { platformAdapter } from './build/platform.js';
import { runner } from './build/run.js';
import { MAX_MESSAGE_BYTES } from './screen-protocol.js';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { HostRun } from './host-run.js';
import { resourceHeader, resourceMap } from './resource-protocol.js';
import { helloSchema } from './protocol.js';
import { cachedHost, cacheRoot, holdBuild } from './build/cache.js';
import type { Managed } from './build/platform.js';

export async function listenHost(heartbeatMs = 15000, managed?: Managed) {
  const history = new History();
  const abort = new AbortController();
  const token = randomBytes(32).toString('hex');
  const http = createServer((_req, res) => res.writeHead(404).end());
  http.maxConnections = 8;
  const sockets = new Set<Socket>();
  http.on('connection', socket => {
    socket.on('error', () => socket.destroy());
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const ws = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  let current: HostRun | undefined;
  let active: WebSocket | undefined;
  let sequence = 0;
  let accepted = 0;
  let closing = false;
  const runs = new Set<string>();
  const retiring = new Set<Promise<void>>();
  function retire(run: HostRun) {
    if (current !== run) return;
    current = undefined;
    active = undefined;
    const done = run.close();
    if (!closing) history.disconnect(run.hello, managed?.device, async device => {
      const adapter = await platformAdapter(run.hello.platform ?? 'android');
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]);
      const context = { env: process.env, run: runner(process.env, signal), signal };
      return adapter.probeDevice?.(context, device) ?? { ok: false, name: 'device', reason: 'Check unavailable' };
    });
    retiring.add(done);
    void done.then(() => retiring.delete(done));
  }

  http.on('upgrade', (req, socket, head) => {
    if (req.url !== '/host' || req.headers.origin !== undefined ||
        req.headers.authorization !== 'Bearer ' + token || closing) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const declarations = req.headersDistinct[resourceHeader];
    ws.handleUpgrade(req, socket, head, peer => {
      const order = ++sequence;
      let alive = true;
      const heartbeat = setInterval(() => {
        if (peer.readyState !== WebSocket.OPEN) return;
        if (!alive) return peer.terminate();
        alive = false;
        peer.ping();
      }, heartbeatMs);
      peer.on('pong', () => { alive = true; });
      let run: HostRun | undefined;
      const timer = setTimeout(() => peer.terminate(), 5000);
      peer.on('error', () => peer.terminate());
      peer.once('close', () => {
        clearTimeout(timer);
        clearInterval(heartbeat);
        if (run) retire(run);
      });
      peer.on('message', (data, binary) => {
        try {
          if (closing || order < accepted) return peer.terminate();
          if (!run && (Array.isArray(data) || data.byteLength > 65536)) throw new Error('Hello too large');
          if (binary) throw new Error('Expected text');
          const input = JSON.parse(data.toString());
          if (run) {
            if (input && typeof input === 'object' && 'diagnostic' in input &&
                (Array.isArray(data) || data.byteLength > MAX_DIAGNOSTIC_BYTES)) return;
            run.receive(input);
            return;
          }
          const hello = helloSchema.parse(input);
          const resources = resourceMap(hello.sharedResources, declarations);
          if (managed && (hello.platform !== managed.platform || hello.buildKey !== managed.key)) {
            throw new Error('Unexpected platform or build key');
          }
          if (runs.has(hello.hostRunId)) throw new Error('Reused hostRunId');
          let hostMode = managed?.hostMode;
          if (!managed && hello.buildKey) {
            const root = cacheRoot();
            peer.once('close', holdBuild(root, hello.buildKey));
            hostMode = cachedHost(root, hello.buildKey);
          }
          runs.add(hello.hostRunId);
          clearTimeout(timer);
          run = new HostRun(hello, frame => {
            if (peer.readyState !== WebSocket.OPEN) return false;
            peer.send(JSON.stringify(frame), error => { if (error) peer.terminate(); });
          }, undefined, undefined, history, hostMode, resources);
          // A delayed hello from an earlier upgrade cannot reclaim the connection.
          const previous = active;
          if (current) retire(current);
          accepted = order;
          active = peer;
          current = run;
          previous?.terminate();
        } catch {
          peer.terminate();
        }
      });
    });
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('Missing WebSocket port');
  return {
    connectUrl: `rnbox://connect?port=${address.port}&token=${token}`,
    history,
    get current() { return current; },
    async close() {
      closing = true;
      abort.abort();
      history.stop();
      http.close();
      if (current) retire(current);
      for (const socket of sockets) socket.destroy();
      ws.close();
      await Promise.all(retiring);
    },
  };
}
