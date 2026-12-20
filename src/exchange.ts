import { createConnection } from 'node:net';
import { timeout, type Address, type Command } from './commands.js';
import { acquired, abortLease } from './local-channel.js';
import { MAX_MESSAGE_BYTES } from './screen-protocol.js';

export type Lease = { address: Address; signal: AbortSignal };
export type LeaseCallback<T> = (lease: Lease) => Promise<T>;

export function exchange(path: string, command: Command, signal?: AbortSignal,
  callback?: LeaseCallback<void>): Promise<unknown> {
  signal?.throwIfAborted();
  const budget = 'target' in command || command.op === 'create' ? timeout(command) : 0;
  return new Promise((accept, reject) => {
    const socket = createConnection(path);
    const controller = new AbortController();
    let leaseId: string | undefined;
    let deadline: NodeJS.Timeout | undefined;
    const cancel = () => {
      controller.abort();
      // Once a callback has started, keep the channel open until it confirms release.
      if (!leaseId) socket.destroy(new DOMException('Command cancelled', 'AbortError'));
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => socket.destroy(new Error('Сервер не ответил, исход неизвестен')), budget + 10_000);
    socket.once('connect', () => socket.write(JSON.stringify(command) + '\n'));
    socket.once('error', reject);
    socket.once('close', () => {
      clearTimeout(timer);
      clearTimeout(deadline);
      controller.abort();
      signal?.removeEventListener('abort', cancel);
      reject(new Error('Соединение с сервером закрыто без ответа'));
    });
    const invalid = () => socket.destroy(new Error('Некорректный ответ локального сервера'));
    let bytes = 0;
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_MESSAGE_BYTES) return invalid();
      data += chunk;
      let end: number;
      while ((end = data.indexOf('\n')) >= 0) {
        let message;
        try { message = JSON.parse(data.slice(0, end)); } catch { return invalid(); }
        data = data.slice(end + 1);
        if (callback && message?.op === 'acquired') {
          const frame = acquired.safeParse(message);
          if (!frame.success || leaseId || controller.signal.aborted) return invalid();
          leaseId = frame.data.leaseId;
          deadline = setTimeout(() => controller.abort(), frame.data.timeoutMs);
          void callback({ address: frame.data.address, signal: controller.signal }).then(() => {
            clearTimeout(deadline);
            if (!socket.destroyed) socket.write(JSON.stringify({ op: 'release', leaseId }) + '\n');
          }, invalid);
        } else if (callback && message?.op === 'abort') {
          if (!abortLease.safeParse(message).success || message.leaseId !== leaseId) return invalid();
          controller.abort();
        } else {
          if (data.length || typeof message?.ok !== 'boolean') return invalid();
          accept(message);
          socket.destroy();
          return;
        }
      }
    });
  });
}
