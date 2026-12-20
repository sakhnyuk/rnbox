import { Channel, TransferGate, type Delivery } from './local-channel.js';
import { profile } from './project.js';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { listenHost } from './transport.js';
import { commandSchema, isDiagnostic, type Result, type Started } from './commands.js';
import { hold } from './build/cache.js';
import type { Managed } from './build/platform.js';

async function serve(path: string, managed?: Managed) {
  const release = managed && hold(managed.root, managed.key, managed.platform + '-' + managed.device);
  try {
    await bind(path, managed, release);
  } catch (error) {
    release?.();
    throw error;
  }
}

async function bind(path: string, managed: Managed | undefined, release: (() => void) | undefined) {
  const transport = await listenHost(undefined, managed);
  const idle = new Set<Socket>();
  const transfers = new TransferGate();
  const server = createServer(socket => {
    idle.add(socket);
    const channel = new Channel(socket, transfers);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => idle.delete(socket));
    socket.setTimeout(5000, () => socket.destroy());
    socket.setEncoding('utf8');
    let buffer = '';
    let started = false;
    socket.on('data', chunk => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > 65536) return socket.destroy();
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      if (end !== buffer.length - 1) return socket.destroy();
      const line = buffer;
      buffer = '';
      if (started) {
        try { channel.control(JSON.parse(line)); } catch { socket.destroy(); }
        return;
      }
      started = true;
      socket.setTimeout(0);
      idle.delete(socket);
      void handle(line, channel).then(result => channel.finish(result));
    });
  });
  server.maxConnections = 128;

  let stopping: Promise<void> | undefined;
  function stop() {
    if (!stopping) {
      server.close();
      for (const socket of idle) socket.destroy();
      stopping = transport.close().finally(release);
    }
    return stopping;
  }

  async function handle(line: string, channel: Channel): Promise<Result | Delivery> {
    try {
      if (stopping) throw new Error('Сервер останавливается');
      const parsed = commandSchema.safeParse(JSON.parse(line));
      if (!parsed.success) throw new Error('Некорректная команда');
      const command = parsed.data;
      if (command.op === 'stop') {
        await stop();
        return { ok: true, op: 'stop' };
      }
      if (isDiagnostic(command)) return await transport.history.query(command, channel.signal);
      const run = transport.current;
      if (command.op === 'list') {
        const sessions = run?.list() ?? [];
        return { ok: true, op: 'list', pid: process.pid, sessions,
          host: run ? { ...run.hello, resources: run.declarations } : null,
          mode: managed ? 'managed' : 'manual',
          ...(run?.hostMode && { hostMode: run.hostMode }),
          window: run?.window.status() ?? { owner: null, pinned: false, active: null, queued: 0, uncertain: false } };
      }
      if (!run) throw new Error('Ожидается подключение хоста');
      const reply = await run.execute(command, channel);
      if (reply.ok && reply.op === 'screenshot') {
        if (transport.current !== run) throw new Error('Host disconnected');
        const { hostRunId, sessionId, generation, requestId, image, png } = reply;
        const metadata = { hostRunId, sessionId, generation, requestId, image, reactNative: profile['react-native'],
          ...(run.hello.buildKey && { buildKey: run.hello.buildKey }) };
        return { ok: true, op: 'screenshot', metadata, png };
      }
      return reply;
    } catch (error) {
      return { ok: false, reason: error instanceof SyntaxError ? 'Некорректный JSON команды' :
        error instanceof Error ? error.message : String(error) };
    }
  }

  try {
    server.listen(path);
    await once(server, 'listening');
  } catch (error) {
    await transport.close();
    throw error;
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const started: Started = { ok: true, op: 'start', pid: process.pid, connectUrl: transport.connectUrl };
  process.send!(started, (error: Error | null) => {
    if (error) void stop();
    if (process.connected) process.disconnect!();
  });
}

try {
  await serve(process.argv[2]!, process.argv[3] && JSON.parse(process.argv[3]));
} catch (error) {
  if (process.connected) process.send!({ ok: false, reason: String(error) });
  process.exitCode = 1;
}
