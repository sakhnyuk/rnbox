import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { AppError, listenEmbedded, networkLimits } from '@rnbox/client';
import * as wire from '@rnbox/client/embedded';
import { authorizeInspector, readConnection } from '../app/registry.js';
import { exclusive, frame, owner } from './control.js';

async function serve(input: unknown) {
  const address = wire.start.parse(input);
  return exclusive(address, async (installation, path, home) => {
    const existing = await owner(path, installation);
    if (existing) return { processId: existing, started: false };
    const connection = readConnection(address.installationId, home);
    const version = wire.bridgeVersion(installation.policy);
    const channel = await listenEmbedded(wire.listenerConfig.parse({ version, installation, connection }));
    const processId = randomUUID();
    const idle = new Set<Socket>();
    let stopping: Promise<void> | undefined;

    function shutdown() {
      return stopping ??= (async () => {
        for (const socket of idle) socket.destroy();
        // Keep the control endpoint until the port and all pending calls are released.
        await channel.close();
        server.close();
      })();
    }

    async function dispatch(q: wire.AnyIpcRequest, signal: AbortSignal): Promise<wire.Response | wire.InspectorResponseV4> {
      const { id } = q;
      let sentWrite = false;
      function remaining() {
        const ms = q.deadline - Date.now();
        if (ms <= 0) throw new AppError('TIMEOUT');
        if (ms > 120000) throw new AppError('INVALID_REQUEST');
        return ms;
      }
      try {
        if ((q.version === 4) !== (version === 4)) throw new AppError('UNSUPPORTED');
        if (stopping) throw new AppError('CLOSED');
        if (q.installationId !== address.installationId || q.platform !== address.platform)
          throw new AppError('STALE_TARGET');
        const ms = remaining();
        if (q.op === 'stop') {
          if (q.processId !== processId) throw new AppError('STALE_TARGET');
          sentWrite = true;
          await shutdown();
          return { id, ok: true, result: { stopped: true } };
        }
        if (q.op === 'status') {
          const peer = await channel.status(ms).catch(e => {
            if (e instanceof AppError && e.code === 'DISCONNECTED') return null;
            throw e;
          });
          return { id, ok: true, result: { ...address, processId, peer, ...(version !== 2 && { bridgeVersion: version }) } };
        }
        const peer = await channel.status(ms);
        if (q.connectionId !== peer.connectionId || q.runtime !== peer.runtime)
          throw new AppError('DISCONNECTED');
        if (q.op === 'inspector') {
          if (!channel.inspector || peer.version === 2) throw new AppError('UNSUPPORTED');
          const authorize = async () => {
            try { authorizeInspector(home, installation, q.owner); }
            catch (error) {
              // Release the revoked peer and control socket before reporting the policy change.
              if (error instanceof AppError && error.code === 'STALE_TARGET') await shutdown();
              throw new AppError('SECURE', sentWrite ? 'unknown' : 'rejected');
            }
          };
          await authorize();
          const budget = remaining();
          sentWrite = wire.inspectorWrite(q.intent.query);
          const result = await channel.inspector(peer, q.owner, q.intent, budget, signal);
          await authorize();
          if (Date.now() >= q.deadline) throw new AppError('TIMEOUT', sentWrite ? 'unknown' : 'rejected');
          return { id, ok: true, result };
        }
        const principal = q.version === 4 ? q.owner : undefined;
        function authorizeAction() {
          if (!principal) return;
          try { authorizeInspector(home, installation, principal); }
          catch (e) {
            if (e instanceof AppError && e.code === 'STALE_TARGET') void shutdown();
            throw new AppError('SECURE', sentWrite ? 'unknown' : 'rejected');
          }
        }
        const result = await channel.call(peer, q.command, remaining(), principal, () => {
          if (signal.aborted) throw new AppError('DISCONNECTED');
          authorizeAction();
          remaining();
          sentWrite = wire.isWrite(q.command);
        });
        authorizeAction();
        if (Date.now() >= q.deadline) throw new AppError('TIMEOUT', sentWrite ? 'unknown' : 'rejected');
        return { id, ok: true, result };
      } catch (e) {
        if (e instanceof AppError) {
          const error = (q.op === 'inspector' ? wire.inspectorFailure : wire.failure).safeParse({ id, ok: false, code: e.code, outcome: e.outcome });
          if (error.success) return error.data;
        }
        return { id, ok: false, code: 'HOST_ERROR', outcome: sentWrite ? 'unknown' : 'rejected' };
      }
    }

    const server = createServer(socket => {
      if (stopping) return socket.destroy();
      idle.add(socket);
      const timer = setTimeout(() => socket.destroy(), 5000);
      socket.on('error', () => socket.destroy());
      socket.once('close', () => { idle.delete(socket); clearTimeout(timer); });
      frame(socket, data => {
        idle.delete(socket);
        clearTimeout(timer);
        const parsed = (data && typeof data === 'object' && 'version' in data && data.version === 4
          ? wire.ipcRequestV4 : wire.ipcRequest).safeParse(data);
        if (!parsed.success) return socket.destroy();
        const q = parsed.data;
        const abort = new AbortController();
        // Let an already dispatched clear settle the claim even when its caller closes.
        if (q.op === 'call' || (q.op === 'inspector' && q.intent.query.action !== 'clear'))
          socket.once('close', () => abort.abort());
        void dispatch(q, abort.signal).then(response => {
          if (socket.destroyed) return;
          let message = JSON.stringify(response) + '\n';
          if (Buffer.byteLength(message) > (q.op === 'inspector' ? networkLimits.responseBytes : wire.maxBytes)) {
            const write = q.op === 'call' ? wire.isWrite(q.command) : q.op === 'inspector' && wire.inspectorWrite(q.intent.query);
            message = JSON.stringify({ id: q.id, ok: false, code: 'BAD_RESPONSE', outcome: write ? 'unknown' : 'rejected' }) + '\n';
          }
          socket.setTimeout(3000, () => socket.destroy());
          socket.end(message);
        });
      });
    });
    server.maxConnections = 128;
    try {
      server.listen(path);
      await once(server, 'listening');
    } catch (e) {
      await channel.close();
      throw e;
    }
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    return { processId, started: true, shutdown };
  });
}

process.once('message', async input => {
  try {
    const { processId, started, shutdown } = await serve(input);
    if (!process.connected) return await shutdown?.();
    process.send!({ processId, started }, (error: Error | null) => {
      if (error) void shutdown?.();
      if (process.connected) process.disconnect!();
    });
  } catch (e) {
    const code = e instanceof AppError ? e.code :
      (e as NodeJS.ErrnoException).code === 'EADDRINUSE' ? 'PORT_IN_USE' : 'HOST_ERROR';
    if (process.connected) process.send!({ code }, () => { if (process.connected) process.disconnect!(); });
    process.exitCode = 1;
  }
});
