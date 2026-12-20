import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import { z } from 'zod';
import { address, type Address } from './commands.js';
import { captureMetadataSchema, pngSchema } from './visual-api.js';
import { CLEANUP_MS } from './window.js';

export const delivery = z.strictObject({
  ok: z.literal(true), op: z.literal('screenshot'), metadata: captureMetadataSchema, png: pngSchema,
});
export type Delivery = z.infer<typeof delivery>;
export const acquired = z.strictObject({
  op: z.literal('acquired'), leaseId: z.uuid(), address, timeoutMs: z.int().positive(),
});
const release = z.strictObject({ op: z.literal('release'), leaseId: z.uuid() });
export const abortLease = z.strictObject({ op: z.literal('abort'), leaseId: z.uuid() });

// One slot per daemon, also across replacement of the host connection. The window
// queue may move on to non-image work while a previous client drains its socket.
export class TransferGate {
  private busy = false;
  private readonly waiting = new Set<() => void>();

  acquire(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (!this.busy) {
      this.busy = true;
      return Promise.resolve(true);
    }
    return new Promise(resolve => {
      const cancel = () => {
        this.waiting.delete(start);
        resolve(false);
      };
      const start = () => {
        signal.removeEventListener('abort', cancel);
        resolve(true);
      };
      this.waiting.add(start);
      signal.addEventListener('abort', cancel, { once: true });
    });
  }

  release() {
    const next = this.waiting.values().next().value;
    if (!next) this.busy = false;
    else {
      this.waiting.delete(next);
      next();
    }
  }
}

export class Channel {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private reserved = false;
  private confirm?: (value: unknown) => void;

  constructor(private readonly socket: Socket, private readonly transfers: TransferGate) {
    socket.once('end', () => this.controller.abort());
    socket.once('close', () => this.controller.abort());
  }

  readonly reserve = async (signal: AbortSignal) => {
    this.reserved = await this.transfers.acquire(signal);
    return this.reserved;
  };

  readonly hold = async (target: Address, signal: AbortSignal, timeoutMs: number) => {
    if (timeoutMs <= 0 || signal.aborted || this.signal.aborted) return true; // No lease was issued.
    const leaseId = randomUUID();
    const result = Promise.withResolvers<boolean>();
    let timer: NodeJS.Timeout | undefined;
    const disconnected = () => result.resolve(false);
    const abort = () => {
      this.socket.write(JSON.stringify({ op: 'abort', leaseId }) + '\n');
      timer = setTimeout(disconnected, CLEANUP_MS);
    };
    this.confirm = input => {
      const message = release.safeParse(input);
      if (!message.success || message.data.leaseId !== leaseId) return this.socket.destroy();
      result.resolve(true);
    };
    this.signal.addEventListener('abort', disconnected, { once: true });
    signal.addEventListener('abort', abort, { once: true });
    this.socket.write(JSON.stringify({ op: 'acquired', leaseId, address: target, timeoutMs }) + '\n');
    try {
      return await result.promise;
    } finally {
      clearTimeout(timer);
      this.signal.removeEventListener('abort', disconnected);
      signal.removeEventListener('abort', abort);
      delete this.confirm;
    }
  };

  control(input: unknown) {
    if (this.confirm) this.confirm(input);
    else this.socket.destroy();
  }

  finish(result: unknown) {
    let timer: NodeJS.Timeout | undefined;
    const releaseSlot = () => {
      clearTimeout(timer);
      if (this.reserved) this.transfers.release();
      this.reserved = false;
    };
    if (this.socket.destroyed || this.signal.aborted) return releaseSlot();
    this.socket.once('close', releaseSlot);
    this.socket.once('finish', releaseSlot);
    timer = setTimeout(() => this.socket.destroy(), 5000);
    this.socket.setTimeout(5000);
    this.socket.end(JSON.stringify(result) + '\n');
  }
}
