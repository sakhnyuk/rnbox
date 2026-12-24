import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import {
  AppError,
  condition,
  operation,
  pageOptions,
  selector,
  selectNode,
  type AppClient,
  type ConnectedAppClient,
  type AppIdentity,
  type AppNode,
  type AppRef,
  type AppSnapshot,
  type AppStatus,
  type Locator,
  type Operation,
  type Timeout,
} from '@rnbox/client';
import { networkClient, type InspectorIntent, type InspectorResult } from '@rnbox/client/embedded';
import { networkOptions, profileOptions } from '@rnbox/client/devtools';

type Results = { [K in Operation]: Awaited<ReturnType<AppClient[K]>> };
export type Result<K extends Operation> = Results[K];
export type Params = { ref?: unknown; value?: string; mode?: string; page?: z.infer<typeof pageOptions> };
export interface Adapter {
  status(ms: number, signal?: AbortSignal): Promise<AppStatus>;
  inspector?(s: AppStatus, intent: InspectorIntent, ms: number, signal?: AbortSignal): Promise<InspectorResult>;
  run<K extends Operation>(s: AppStatus, op: K, params: Params, ms: number): Promise<Result<K>>;
  close(): Promise<void>;
}
export function support(allowed: Operation[], available: Operation[], unavailable: Operation[] = []) {
  const capabilities = {} as AppStatus['capabilities'];
  const limitations: AppStatus['limitations'] = {};
  for (const op of operation.options) {
    capabilities[op] = allowed.includes(op) && available.includes(op);
    if (!capabilities[op])
      limitations[op] = !allowed.includes(op) ? 'disabled' : unavailable.includes(op) ? 'unavailable' : 'missing';
  }
  return { capabilities, limitations };
}
export function identity({ targetId, runtime, connectionId }: AppIdentity) {
  return { targetId, runtime, connectionId };
}
function same(a: AppIdentity, b: AppIdentity) {
  return a.targetId === b.targetId && a.runtime === b.runtime && a.connectionId === b.connectionId;
}
const refs = new WeakMap<AppRef, { owner: AppIdentity; raw: unknown; secure: boolean }>();
export function node(s: AppStatus, raw: unknown, data: Omit<AppNode, 'ref'>): AppNode {
  const ref = Object.freeze({}) as AppRef;
  refs.set(ref, { owner: identity(s), raw, secure: !!data.secure });
  const { text, value, ...metadata } = data;
  return {
    ref,
    ...metadata,
    ...((s.mode === 'embedded' || s.testData) &&
      !data.secure && {
        ...(text !== undefined && { text }),
        ...(value !== undefined && { value }),
      }),
  };
}
function valid<T>(schema: z.ZodType<T>, data: unknown) {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new AppError('INVALID_OPTIONS');
  return parsed.data;
}
export function application(adapter: Adapter): ConnectedAppClient {
  const closing = new AbortController();
  let closed = false;
  let busy = false;
  let recording: AppIdentity | undefined;
  type Budget = () => number;
  async function use<T>(options: Timeout | undefined, fn: (s: AppStatus, left: Budget) => Promise<T>) {
    if (closed) throw new AppError('CLOSED');
    if (busy) throw new AppError('BUSY');
    const end = performance.now() + valid(z.int().min(1).max(120000), options?.timeoutMs ?? 10000);
    const left = () => {
      if (closed) throw new AppError('CLOSED');
      const ms = Math.ceil(end - performance.now());
      if (ms <= 0) throw new AppError('TIMEOUT');
      return ms;
    };
    busy = true;
    try {
      return await fn(await adapter.status(left()), left);
    } finally {
      busy = false;
    }
  }
  function run<K extends Operation>(s: AppStatus, op: K, p: Params, left: Budget) {
    if (!s.connected) throw new AppError('DISCONNECTED');
    if (!s.capabilities[op]) throw new AppError('UNSUPPORTED');
    return adapter.run(s, op, p, left());
  }
  function locate<K extends 'owners' | 'press' | 'fill' | 'react'>(
    op: K,
    q: Locator | undefined,
    options?: Timeout,
    value?: string,
  ) {
    const selected = q && refs.has(q as AppRef) ? (q as AppRef) : undefined;
    const parsed = !selected && !(q === undefined && op === 'react') ? selector.safeParse(q) : undefined;
    if (parsed && !parsed.success) return Promise.reject(new AppError('INVALID_OPTIONS'));
    return use<Result<K>>(options, async (s, left) => {
      if (!s.capabilities[op]) throw new AppError('UNSUPPORTED');
      if (op === 'fill') valid(z.string().max(2048), value);
      if (q === undefined && op === 'react') return await run(s, op, {}, left);
      const ref = selected ?? selectNode(await run(s, 'inspect', {}, left), parsed!.data!.testID).ref;
      const entry = refs.get(ref);
      if (!entry || !same(s, entry.owner)) throw new AppError('STALE_REF');
      if (entry.secure) throw new AppError('SECURE');
      return await run(s, op, { ref: entry.raw, ...(value !== undefined && { value }) }, left);
    });
  }
  async function poll(s: AppStatus, left: Budget, predicate: (tree: AppSnapshot) => boolean) {
    for (;;) {
      let tree;
      try {
        tree = await run(s, 'inspect', {}, left);
      } catch (e) {
        if (!(e instanceof AppError && e.code === 'NO_ROOT')) throw e;
      }
      if (tree && predicate(tree)) {
        left();
        return tree;
      }
      await sleep(Math.min(left(), 75));
    }
  }
  function events(op: 'errors' | 'logs', options: Parameters<AppClient['logs']>[0] = {}) {
    const { timeoutMs, ...page } = options;
    return use(timeoutMs === undefined ? {} : { timeoutMs }, (s, left) =>
      run(s, op, { page: valid(pageOptions, page) }, left),
    );
  }
  return {
    networkInspector: networkClient(async (intent, left, signal, pin) => {
      if (busy) throw new AppError('BUSY');
      busy = true;
      try {
        const status = await adapter.status(left(), signal);
        pin(status);
        if (!adapter.inspector || !status.networkInspector) throw new AppError('UNSUPPORTED');
        return await adapter.inspector(status, intent, left(), signal);
      } finally { busy = false; }
    }, closing.signal),
    status: (o) => use(o, async (s, left) => {
      left();
      return s;
    }),
    inspect: (o) => use(o, (s, left) => run(s, 'inspect', {}, left)),
    press: (q, o) => locate('press', q, o),
    fill: (q, v, o) => locate('fill', q, o, v),
    owners: (q, o) => locate('owners', q, o),
    react: (q, o) => locate('react', q, o),
    waitFor: (predicate, o) => use(o, (s, left) => poll(s, left, predicate)),
    wait: (query, o) =>
      use(o, (s, left) => {
        const q = valid(condition, query);
        if (s.mode === 'hosted' && !s.testData && (q.text !== undefined || q.value !== undefined)) throw new AppError('UNSUPPORTED');
        return poll(s, left, (tree) => {
          const matches = tree.nodes.filter((n) => n.testID === q.testID);
          if (matches.length > 1) throw new AppError('AMBIGUOUS');
          const n = matches[0];
          if (q.absent) return !n;
          return !!n && (q.text === undefined || q.text === n.text) && (q.value === undefined || q.value === n.value);
        });
      }),
    logs: (o) => events('logs', o),
    errors: (o) => events('errors', o),
    network: (mode = 'read', o) =>
      use(o, (s, left) => run(s, 'network', { mode: valid(networkOptions.mode, mode) }, left)),
    profile: (mode, o) =>
      use(o, async (s, left) => {
        if (o?.expected !== undefined && !same(s, o.expected)) throw new AppError('STALE_TARGET');
        if (mode !== 'start' && recording && !same(s, recording)) throw new AppError('STALE_TARGET');
        const result = await run(s, 'profile', { mode: valid(profileOptions.mode, mode) }, left);
        recording = mode === 'stop' ? undefined : identity(s);
        return result;
      }),
    async close() {
      if (!closed) {
        closed = true;
        closing.abort();
        await adapter.close();
      }
    },
  };
}
