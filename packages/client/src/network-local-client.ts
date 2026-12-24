import { isDeepStrictEqual } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { AppError } from './app.js';
import {
  directAction, networkFilters, networkLimits, networkSelection, networkStart,
  type InspectorIntent, type InspectorResult, type NetworkChange, type NetworkFilters, type NetworkInspector,
  type NetworkRead, type NetworkSummary,
} from './network-local.js';

type Read = { timeoutMs?: number | undefined; signal?: AbortSignal | undefined };
type Scoped = { targetId: string; runtime: string; connectionId: string };
type Run = (intent: InspectorIntent, left: () => number, signal: AbortSignal | undefined,
  pin: (s: Scoped) => void) => Promise<InspectorResult>;
type Page = Extract<InspectorResult, { action: 'list' }> & Scoped;
type Row = Page['rows'][number];
type Scope = Scoped & { generation: number };
const scope = z.strictObject({
  targetId: z.string().min(1).max(256), runtime: z.uuid(), connectionId: z.uuid(), generation: z.int().positive(),
});
const ref = scope.extend({ rowId: z.int().positive() });
const cursor = scope.extend({
  seen: z.array(z.int().positive()).max(networkLimits.rows).optional(),
  dropped: z.int().nonnegative(), mode: z.enum(['snapshot', 'changes']),
  after: z.int().nonnegative(), through: z.int().nonnegative().optional(),
}).refine(c => c.through === undefined || c.after <= c.through);
const readOptions = {
  signal: z.instanceof(AbortSignal).optional(), timeoutMs: z.int().min(1).max(120000).optional(),
};
const reads = networkFilters.extend({ ...readOptions, since: z.string().optional() });
const listing = reads.extend({ limit: z.int().min(1).max(networkLimits.rows).optional() });
const getting = networkSelection.extend(readOptions);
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
function identity({ targetId, runtime, connectionId, generation }: Scope) {
  return { targetId, runtime, connectionId, generation };
}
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
  let active: (Scoped & { traceId: string }) | undefined;
  function operation(options: Read) {
    const signal = options.signal ? AbortSignal.any([closed, options.signal]) : closed;
    const deadline = performance.now() + (options.timeoutMs ?? 10000);
    let target: Scoped | undefined;
    function left() {
      if (closed.aborted) throw new AppError('CLOSED');
      if (signal.aborted) throw new AppError('ABORTED');
      const ms = Math.ceil(deadline - performance.now());
      if (ms < 1) throw new AppError('TIMEOUT');
      return ms;
    }
    async function call<A extends InspectorIntent['action']>(
      query: InspectorIntent & { action: A }, expected?: Scoped,
    ) {
      left();
      const result = await run(query, left, signal, ({ targetId, connectionId, runtime }) => {
        for (const pin of [target, expected]) {
          if (pin && (pin.targetId !== targetId || pin.connectionId !== connectionId || pin.runtime !== runtime))
            throw new AppError('STALE_TARGET');
        }
        target = { targetId, connectionId, runtime };
      });
      if (!target || result.action !== query.action) throw new AppError('BAD_RESPONSE');
      if (query.action === 'list' || query.action === 'get') left();
      return { ...result, ...target } as Extract<InspectorResult, { action: A }> & Scoped;
    }
    async function pause() {
      try { await sleep(Math.min(75, left()), undefined, { signal }); }
      catch { left(); }
      left();
    }
    // A foreground action can hold the bridge during a poll. Retry only
    // rejected reads, keeping the cursor, target and original deadline.
    async function poll<A extends 'list' | 'get'>(
      query: InspectorIntent & { action: A }, expected?: Scope,
    ) {
      for (;;) {
        try {
          return await call<A>(query, expected);
        } catch (error) {
          if (!(error instanceof AppError && error.outcome === 'rejected' &&
              (error.code === 'BUSY' || error.code === 'SESSION_BUSY'))) throw error;
          await pause();
        }
      }
    }
    async function matching(row: Row, page: Page, q: NetworkFilters): Promise<Row | undefined> {
      if (!q.actionId) return match(row, q) ? row : undefined;
      if (row.source === 'fetch' && !row.delegated) return;
      try {
        const result = await poll({ op: 'networkInspector', action: 'get', generation: page.generation,
          rowId: row.id, selection: { include: ['correlation'] } }, identity(page));
        const current = result.row;
        if (current.id !== row.id || current.startSeq !== row.startSeq || current.ms !== row.ms ||
            current.url !== row.url || current.routeId !== row.routeId || current.source !== row.source ||
            current.delegated !== row.delegated || current.method !== row.method || current.seq < row.seq ||
            (current.seq === row.seq && !isDeepStrictEqual(current, row)))
          throw new AppError('BAD_RESPONSE');
        // A later confirmation is a distinct change. Never attribute it to an older event.
        if (page.mode === 'changes' && row.seq !== current.seq) return;
        if (directAction(result.sections.correlation) === q.actionId && match(current, q)) return current;
      } catch (e) {
        if (e instanceof AppError && (e.code === 'EVICTED' || e.code === 'NOT_FOUND')) throw new AppError('EVENTS_LOST');
        throw e;
      }
    }
    return { call, poll, pause, left, matching };
  }

  async function list(options: NetworkRead & { limit?: number } = {}) {
    const q = parse(listing, options);
    const { poll, matching } = operation(q);
    const since = q.since === undefined ? undefined : decode(cursor, q.since, 'STALE_CURSOR');
    let after = since?.after ?? 0;
    let through = since?.through;
    let expected = since && identity(since);
    const rows: NetworkSummary[] = [];
    const seen = new Set(since?.seen);
    const limit = q.limit ?? networkLimits.rows;
    let lost = 0;
    for (;;) {
      const page = await poll({ op: 'networkInspector', action: 'list', mode: 'snapshot', after, through, generation: expected?.generation,
        limit: Math.min(limit - rows.length, networkLimits.pageSize) }, expected);
      expected = identity(page);
      lost += page.lost;
      for (const row of page.rows) {
        if (seen.has(row.id) || seen.size >= networkLimits.rows) throw new AppError('BAD_RESPONSE');
        seen.add(row.id);
        const selected = await matching(row, page, q);
        if (selected) rows.push(summary(page, selected));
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
    const { poll, pause, left, matching } = operation(q);
    const since = q.since === undefined ? undefined : decode(cursor, q.since, 'STALE_CURSOR');
    const start = since ?? await poll({ op: 'networkInspector', action: 'list', mode: 'head', after: 0, limit: 1 });
    const expected = identity(start);
    const boundary = 'after' in start ? start.through ?? start.after : start.through;
    if ('lost' in start && start.lost) throw new AppError('EVENTS_LOST');
    let after = boundary;
    let through: number | undefined;
    let limit = wait ? networkLimits.pageSize : 1;
    for (;;) {
      const page = await poll({ op: 'networkInspector', action: 'list', mode: 'changes',
        generation: expected.generation, after, through, limit }, expected);
      if (page.lost || page.dropped > start.dropped) throw new AppError('EVENTS_LOST');
      let row: Row | undefined;
      for (const candidate of page.rows) {
        if (wait && (candidate.startSeq <= boundary || (!q.pending && candidate.state === 'pending'))) continue;
        row = await matching(candidate, page, q);
        if (row) break;
      }
      // Scan rejected runs in batches. After yielding a match, re-read any tail
      // in the same window, checking the same connection and history generation on every read.
      limit = wait || (!row && page.hasMore) ? networkLimits.pageSize : 1;
      if (row) {
        left();
        yield { row: summary(page, row), cursor: encode({ ...expected, mode: 'changes', dropped: page.dropped, after: row.seq }),
          lost: page.lost, evicted: page.evicted, dropped: page.dropped };
        if (row.seq !== page.rows.at(-1)?.seq) {
          after = row.seq;
          through = page.through;
          continue;
        }
      }
      after = page.next;
      through = page.hasMore ? page.through : undefined;
      if (!page.hasMore) await pause();
    }
  }
  return {
    async start(options) {
      const { signal, timeoutMs, ...input } = parse(networkStart.extend(readOptions), options);
      const result = await operation({ signal, timeoutMs }).call({ op: 'networkInspector', action: 'start', ...input });
      active = result;
      return { id: result.traceId, cursor: encode({ ...identity(result), mode: 'changes', dropped: result.dropped, after: result.cursor }) };
    },
    list,
    async get(token, options = {}) {
      const { signal, timeoutMs, ...selection } = parse(getting, options);
      const { rowId, ...expected } = decode(ref, token, 'STALE_REF');
      const { poll, pause } = operation({ signal, timeoutMs });
      let last: (Extract<InspectorResult, { action: 'get' }> & Scoped) | undefined;
      for (;;) {
        let result: Extract<InspectorResult, { action: 'get' }> & Scoped;
        try {
          if (last) await pause();
          result = await poll({ op: 'networkInspector', action: 'get', generation: expected.generation, selection, rowId }, expected);
        } catch (e) {
          if (last && e instanceof AppError && e.code === 'TIMEOUT' &&
              (last.sections.correlation?.state === 'pending' || last.sections.transport?.state === 'pending'))
            return { ...summary(last, last.row), sections: last.sections };
          throw e;
        }
        const pending = result.sections.correlation?.state === 'pending' ||
          result.sections.transport?.state === 'pending' ||
          (['request', 'response'] as const).some(side => result.row[side].state === 'pending' &&
            (!selection.include || selection.include.includes(side)));
        if (!timeoutMs || !pending) return { ...summary(result, result.row), sections: result.sections };
        last = result;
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
      const traceId = id === undefined ? active?.traceId : parse(z.uuid(), id);
      await op.call({ op: 'networkInspector', action: 'stop', traceId }, active?.traceId === traceId ? active : undefined);
      active = undefined;
      return { stopped: true };
    },
    async clear(options = {}) {
      const op = operation(parse(z.strictObject(readOptions), options));
      await op.call({ op: 'networkInspector', action: 'clear' });
      active = undefined;
      return { cleared: true };
    },
  };
}
