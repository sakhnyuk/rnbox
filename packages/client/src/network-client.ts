import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { AppError, type AppIdentity } from './app.js';
import {
  networkFilters, networkLimits, networkSelection, networkStart,
  type NetworkChange, type NetworkFilters, type NetworkInspector,
  type NetworkRead, type NetworkSummary,
} from './network.js';
import type { InspectorIntent, InspectorResult } from './network-wire.js';

type Read = { timeoutMs?: number | undefined; signal?: AbortSignal | undefined };
type Run = (intent: InspectorIntent, left: () => number, signal: AbortSignal | undefined,
  pin: (s: AppIdentity) => void) => Promise<InspectorResult>;
type Page = Extract<InspectorResult, { action: 'list' }>;
type Row = Page['rows'][number];
type Scope = Pick<Page, 'captureId' | 'generation'>;
const scope = z.strictObject({ captureId: z.uuid(), generation: z.int().positive() });
const ref = scope.extend({ rowId: z.int().positive() });
const cursor = scope.extend({
  seen: z.array(z.int().positive()).max(networkLimits.rows).optional(),
  dropped: z.int().nonnegative(), mode: z.enum(['snapshot', 'changes']), after: z.int().nonnegative(), through: z.int().nonnegative().optional(),
}).refine(c => c.through === undefined || c.after <= c.through);
const readOptions = {
  signal: z.instanceof(AbortSignal).optional(), timeoutMs: z.int().min(1).max(120000).optional(),
};
const reads = networkFilters.extend({ ...readOptions, since: z.string().optional() });
const listing = reads.extend({ limit: z.int().min(1).max(networkLimits.rows).optional() });
const getting = z.union([
  networkSelection.options[0].extend(readOptions), networkSelection.options[1].extend(readOptions),
]);
function parse<T>(schema: z.ZodType<T>, input: unknown, code = 'INVALID_OPTIONS') {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new AppError(code);
  return parsed.data;
}
function encode(value: object) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}
function decode<T>(schema: z.ZodType<T>, token: string, code: string) {
  try {
    if (typeof token !== 'string' || token.length > 4096 || !/^[\w-]+$/.test(token)) throw new Error();
    return parse(schema, JSON.parse(Buffer.from(token, 'base64url').toString()));
  } catch { throw new AppError(code); }
}
function identity({ captureId, generation }: Scope) { return { captureId, generation }; }
function summary(page: Scope, { id, seq, startSeq, ...row }: Row): NetworkSummary {
  return { ...row, ref: encode({ ...identity(page), rowId: id }) };
}
function match(row: Row, q: NetworkFilters) {
  const failed = (row.status ?? 0) >= 400 || ['error', 'abort', 'timeout'].includes(row.state);
  return (q.method === undefined || q.method === row.method) &&
    (q.url === undefined || !!row.url?.includes(q.url)) &&
    (q.status === undefined || (typeof q.status === 'number' ? row.status === q.status :
      row.status !== undefined && Math.floor(row.status / 100) === Number(q.status[0]))) &&
    (q.pending === undefined || q.pending === (row.state === 'pending')) &&
    (q.failed === undefined || q.failed === failed) &&
    (q.slowerThanMs === undefined || (row.durationMs !== undefined && row.durationMs > q.slowerThanMs));
}

export function networkClient(run: Run, closed: AbortSignal): NetworkInspector {
  // Pin a client's subsequent writes even if another process sharing the context starts a new capture.
  let active: Scope | undefined;
  function operation(options: Read) {
    const signal = options.signal ? AbortSignal.any([closed, options.signal]) : closed;
    const deadline = performance.now() + (options.timeoutMs ?? 10000);
    let target: AppIdentity | undefined;
    function left() {
      if (closed.aborted) throw new AppError('CLOSED');
      if (signal.aborted) throw new AppError('ABORTED');
      const ms = Math.ceil(deadline - performance.now());
      if (ms < 1) throw new AppError('TIMEOUT');
      return ms;
    }
    async function call<A extends InspectorIntent['query']['action']>(
      query: InspectorIntent['query'] & { action: A }, expected?: InspectorIntent['expected'],
    ) {
      left();
      const result = await run({ query, expected }, left, signal, s => {
        if (target && (target.connectionId !== s.connectionId || target.runtime !== s.runtime ||
            target.targetId !== s.targetId)) throw new AppError('STALE_TARGET');
        target = s;
      });
      if (result.action !== query.action) throw new AppError('BAD_RESPONSE');
      if (query.action === 'list' || query.action === 'get') left();
      active = result.action === 'clear' ? undefined : identity(result);
      return result as Extract<InspectorResult, { action: A }>;
    }
    async function pause() {
      try { await sleep(Math.min(75, left()), undefined, { signal }); }
      catch { left(); }
      left();
    }
    return { call, pause, left };
  }

  async function list(options: NetworkRead & { limit?: number } = {}) {
    const q = parse(listing, options);
    const { call } = operation(q);
    const since = q.since === undefined ? undefined : decode(cursor, q.since, 'STALE_CURSOR');
    let after = since?.after ?? 0;
    let through = since?.through;
    let expected = since && identity(since);
    const rows: NetworkSummary[] = [];
    const seen = new Set(since?.seen);
    const limit = q.limit ?? networkLimits.rows;
    let lost = 0;
    for (;;) {
      const page = await call({ action: 'list', mode: 'snapshot', after, through,
        limit: Math.min(limit - rows.length, networkLimits.pageSize) }, expected);
      expected = identity(page);
      lost += page.lost;
      for (const row of page.rows) {
        if (seen.has(row.id) || seen.size >= networkLimits.rows) throw new AppError('BAD_RESPONSE');
        seen.add(row.id);
        if (match(row, q)) rows.push(summary(page, row));
      }
      after = page.next;
      through = page.through;
      if (!page.hasMore || rows.length === limit) {
        const token = encode({ ...expected, mode: 'snapshot', dropped: page.dropped, after,
          ...(page.hasMore && { through, seen: [...seen] }) });
        return { rows, cursor: token, hasMore: page.hasMore, lost, evicted: page.evicted, dropped: page.dropped };
      }
    }
  }

  async function* changes(options: NetworkRead, wait: boolean): AsyncGenerator<NetworkChange> {
    const q = parse(reads, options);
    const { call, pause, left } = operation(q);
    const since = q.since === undefined ? undefined : decode(cursor, q.since, 'STALE_CURSOR');
    // A foreground action can hold the bridge during a poll. Retry only
    // rejected reads, keeping the cursor, target and original deadline.
    async function poll(query: Extract<InspectorIntent['query'], { action: 'list' }>, expected?: Scope) {
      for (;;) {
        try {
          return await call(query, expected);
        } catch (error) {
          if (!(error instanceof AppError && error.code === 'BUSY' && error.outcome === 'rejected')) throw error;
          await pause();
        }
      }
    }
    const start = since ?? await poll({ action: 'list', mode: 'head', after: 0, limit: 1 });
    const expected = identity(start);
    const boundary = 'after' in start ? start.through ?? start.after : start.through;
    if ('lost' in start && start.lost) throw new AppError('EVENTS_LOST');
    let after = boundary;
    let through: number | undefined;
    let limit = wait ? networkLimits.pageSize : 1;
    for (;;) {
      const page = await poll({ action: 'list', mode: 'changes', after, through, limit }, expected);
      if (page.lost || page.dropped > start.dropped) throw new AppError('EVENTS_LOST');
      const row = page.rows.find(r =>
        (!wait || (r.startSeq > boundary && (q.pending || r.state !== 'pending'))) && match(r, q));
      // Scan rejected runs in batches. After yielding a match, re-read any tail
      // in the same window, rechecking the owner and capture even across processes.
      limit = wait || (!row && page.hasMore) ? networkLimits.pageSize : 1;
      if (row) {
        left();
        yield { row: summary(page, row), cursor: encode({ ...expected, mode: 'changes', dropped: page.dropped, after: row.seq }),
          lost: page.lost, evicted: page.evicted, dropped: page.dropped };
        if (row !== page.rows.at(-1)) {
          after = row.seq;
          through = page.through;
          continue;
        }
      }
      after = page.next;
      through = page.hasMore ? page.through : undefined;
      if (!page.hasMore) {
        if (!page.active) return;
        await pause();
      }
    }
  }
  return {
    async start(options) {
      const { signal, timeoutMs, ...input } = parse(networkStart.extend(readOptions), options);
      const result = await operation({ signal, timeoutMs }).call({ action: 'start', ...input });
      return { id: result.captureId, cursor: encode({ ...identity(result), mode: 'changes', dropped: 0, after: result.cursor }) };
    },
    list,
    async get(token, options = {}) {
      const { signal, timeoutMs, ...selection } = parse(getting, options);
      const { rowId, ...expected } = decode(ref, token, 'STALE_REF');
      const { call, pause } = operation({ signal, timeoutMs });
      for (;;) {
        const result = await call({ action: 'get', selection, rowId }, expected);
        const pending = (['request', 'response'] as const).some(side => result.row[side].state === 'pending' &&
          ('section' in selection ? selection.section === side : !selection.include || selection.include.includes(side)));
        if (!timeoutMs || !pending) return { ...summary(result, result.row), sections: result.sections };
        await pause();
      }
    },
    async wait(options = {}) {
      for await (const { row, cursor, ...loss } of changes(options, true)) return { ...row, ...loss };
      throw new AppError('NOT_FOUND');
    },
    watch: (options = {}) => changes(options, false),
    async waterfall(options = {}) {
      const { rows, cursor, hasMore, ...loss } = await list(options);
      if (hasMore) throw new AppError('EVENTS_LOST');
      const first = Math.min(...rows.map(row => row.ms));
      const end = (row: NetworkSummary) => row.state === 'pending' ? Infinity : row.ms + (row.durationMs ?? 0);
      return { ...loss, rows: rows.map(row => ({
        ...row, offsetMs: row.ms - first,
        overlaps: rows.filter(other => row !== other && row.ms < end(other) && other.ms < end(row)).map(other => other.ref),
      })) };
    },
    async stop(id, options = {}) {
      const op = operation(parse(z.strictObject(readOptions), options));
      await op.call({ action: 'stop' }, id === undefined ? active : { captureId: parse(z.uuid(), id) });
      return { stopped: true };
    },
    async clear(options) {
      const op = operation(parse(z.strictObject({ ...readOptions, details: z.literal(true) }), options));
      await op.call({ action: 'clear', details: true }, active);
      return { cleared: true };
    },
  };
}
