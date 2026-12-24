// Local Metro network contract. The enclosing session checks version, request ID and binding.
import { z } from 'zod';
import { AppError } from './app.js';
import { source } from './devtools.js';
import { maskLimits, maskUrl, validHeader, validShape } from './network-mask.js';
import { correlation, extension, extensions, extensionReadiness, transport } from './network-trace.js';

export { correlation, extension, extensions, extensionReadiness, transport, directAction, traceLimits,
  type Correlation, type NetworkExtension, type Transport } from './network-trace.js';
export const networkLimits = Object.freeze({
  ...maskLimits, rows: 100, changes: 400, historyBytes: 2 * 1024 * 1024, readers: 4, frames: 8,
  stackDepth: 48, pageSize: 25, responseBytes: 256 * 1024, logBytes: 1024 * 1024,
  defaultDurationMs: 60000, maxDurationMs: 300000,
});
const count = z.int().nonnegative();
const positive = z.int().positive();
const ms = z.number().min(0).max(Number.MAX_SAFE_INTEGER);
const status = z.int().min(100).max(599);
const method = z.enum(['GET', 'HEAD', 'POST', 'DELETE', 'PUT', 'PATCH', 'OPTIONS', 'OTHER']);
const via = z.enum(['xhr', 'fetch']);
const availability = z.enum(['ready', 'missing', 'unavailable']);
export const networkSources = z.strictObject({ xhr: availability, fetch: availability })
  .refine(s => s.xhr === 'ready' || s.fetch === 'ready');
const field = z.enum(['request', 'response', 'initiator', 'timing', 'headers']);
const unique = (v: string[]) => new Set(v).size === v.length;
export const networkReadiness = z.strictObject({
  fields: z.array(field).min(1).max(5).refine(unique), extensions: extensionReadiness.optional(),
});
export type NetworkStatus = z.infer<typeof networkReadiness> & { limits: typeof networkLimits };
export const networkStart = z.strictObject({
  extensions, durationMs: positive.max(networkLimits.maxDurationMs).optional(),
});
export const networkSelection = z.strictObject({
  include: z.array(z.union([field, extension])).min(1).max(7).refine(unique).optional(),
});
export const networkFilters = z.strictObject({
  actionId: z.uuid().optional(), method: method.optional(),
  status: z.union([status, z.enum(['1xx', '2xx', '3xx', '4xx', '5xx'])]).optional(),
  url: z.string().min(1).max(768).optional(), failed: z.boolean().optional(),
  pending: z.boolean().optional(), slowerThanMs: ms.optional(),
});

export const maskedShape = z.array(z.strictObject({
  depth: count.max(maskLimits.depth), name: z.string().max(maskLimits.name).optional(),
  kind: z.enum(['object', 'array', 'number', 'string', 'boolean', 'null', 'redacted']),
  value: z.union([z.boolean(), z.number(), z.string().max(maskLimits.string)]).optional(),
})).min(1).max(maskLimits.keys).refine(validShape);
const headerPairs = z.array(z.strictObject({
  name: z.string().max(maskLimits.name), value: z.string().max(maskLimits.headerValue),
}).refine(validHeader)).max(maskLimits.headers);
export const networkHeaders = z.strictObject({ request: headerPairs.optional(), response: headerPairs.optional() });
const info = z.strictObject({
  state: z.enum(['pending', 'empty', 'ready', 'unsupported', 'tooLarge', 'invalid', 'unavailable', 'overloaded',
    'timeout', 'failed', 'interrupted']), truncated: z.literal(true).optional(),
}).refine(b => !b.truncated || b.state === 'ready');
export const maskedBody = info.safeExtend({ shape: maskedShape.optional() })
  .refine(b => b.state === 'ready' ? !!b.shape !== !!b.truncated : !b.shape && !b.truncated);
const location = source.refine(s => !/[\x00-\x1f\x7f]/.test(s.file));
const caller = z.strictObject({
  source: location.optional(), revision: z.uuid().optional(),
  frames: z.array(location).min(1).max(networkLimits.frames).optional(),
  reason: z.enum(['unavailable', 'noMap', 'staleMap', 'noFrames']).optional(),
}).refine(i => i.source ? !!i.revision && !i.reason : !!i.reason && !i.revision && !i.frames);

const common = {
  id: positive, method, state: z.enum(['pending', 'done', 'error', 'abort', 'timeout']),
  ms, durationMs: ms.optional(), status: status.optional(),
  url: z.string().max(768).refine(url => maskUrl(url) === url).optional(), routeId: z.uuidv4().optional(),
  // Only the verified polyfill may associate a public fetch call with a particular XHR.
  delegated: z.literal(true).optional(),
};
const summary = z.strictObject({ ...common, source: via, request: info, response: info });
function validRow(r: Pick<z.infer<typeof summary>, 'state' | 'durationMs' | 'status' | 'url' | 'routeId'>) {
  return !!r.url !== !!r.routeId && (r.state === 'pending'
    ? r.status === undefined && r.durationMs === undefined : r.durationMs !== undefined);
}
export const networkRow = summary.extend({ startSeq: positive, seq: positive })
  .refine(r => validRow(r) && r.startSeq <= r.seq && (!r.delegated || r.source === 'fetch'));
const metadata = caller.safeExtend({ ...common, via, request: maskedBody, response: maskedBody, headers: networkHeaders.optional() })
  .refine(r => validRow(r) && (!r.delegated || r.via === 'fetch'));
export const sessionNetworkResult = z.strictObject({
  generation: positive, source: z.enum(['xhr', 'fetch', 'mixed']), dropped: count, pendingRequests: count,
  reason: z.literal('Network observation limited').optional(), requests: z.array(metadata).max(networkLimits.rows),
}).refine(log => log.requests.every((row, i) => (!i || row.id > log.requests[i - 1]!.id) &&
  (log.source === 'mixed' || row.via === log.source)) &&
  log.pendingRequests >= log.requests.filter(row => row.state === 'pending').length);
export type SessionNetworkResult = z.infer<typeof sessionNetworkResult>;

export const networkSections = z.strictObject({
  headers: networkHeaders.optional(),
  request: maskedBody.optional(), response: maskedBody.optional(), initiator: caller.optional(),
  timing: z.strictObject({ sendMs: ms, loadendMs: ms.optional() }).optional(),
  correlation: correlation.optional(), transport: transport.optional(),
});

const op = z.literal('networkInspector');
const mode = z.enum(['snapshot', 'changes', 'head']);
export const inspectorCommand = z.discriminatedUnion('action', [
  networkStart.extend({ op, action: z.literal('start') }),
  z.strictObject({ op, action: z.literal('stop'), traceId: z.uuid().optional() }),
  z.strictObject({ op, action: z.literal('clear') }),
  z.strictObject({ op, action: z.literal('list'), generation: positive.optional(), mode,
    after: count, through: count.optional(), limit: positive.max(networkLimits.pageSize) })
    .refine(q => (q.through === undefined || q.after <= q.through) &&
      (q.mode !== 'head' || (!q.after && q.through === undefined)) && (!q.after || !!q.generation)),
  z.strictObject({ op, action: z.literal('get'), generation: positive, rowId: positive, selection: networkSelection }),
]);
export type InspectorCommand = z.infer<typeof inspectorCommand>;
// A local call forwards the exact command. Target and connection live in the enclosing binding.
export const inspectorIntent = inspectorCommand;
export type InspectorIntent = InspectorCommand;
export function inspectorWrite(q: InspectorCommand) {
  return q.action !== 'get' && q.action !== 'list';
}
const loss = { lost: count, evicted: count, dropped: count };
export const inspectorResult = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('start'), generation: positive, traceId: z.uuid(), cursor: count, dropped: count }),
  z.strictObject({ action: z.literal('stop'), generation: positive, traceId: z.uuid(), stopped: z.literal(true) }),
  z.strictObject({ action: z.literal('clear'), generation: positive, cleared: z.literal(true) }),
  z.strictObject({ action: z.literal('get'), generation: positive, row: networkRow, sections: networkSections }),
  z.strictObject({ action: z.literal('list'), generation: positive, mode, ...loss,
    rows: z.array(networkRow).max(networkLimits.pageSize), next: count, through: count, hasMore: z.boolean() })
    .refine(p => p.next <= p.through && p.hasMore === (p.next < p.through) &&
      (p.mode !== 'head' || (!p.rows.length && !p.hasMore))),
]);
export type InspectorResult = z.infer<typeof inspectorResult>;

const attempt = { traceId: z.uuid(), attempt: positive };
export const nativeOpen = z.strictObject({ ...attempt, remainingMs: positive.max(networkLimits.maxDurationMs) });
export const nativeConfirm = z.strictObject({ ...attempt, rid: count });
export const nativeComplete = nativeConfirm.extend({ section: transport.refine(s => s.state !== 'pending') });
export const nativeRevoke = z.strictObject(attempt);
export type NativeOpen = z.infer<typeof nativeOpen>;
export type NativeConfirm = z.infer<typeof nativeConfirm>;
export type NativeComplete = z.infer<typeof nativeComplete>;
export function matchesNativeAttempt(open: NativeOpen, confirm: NativeConfirm, result: NativeComplete) {
  return [confirm, result].every(v => v.traceId === open.traceId && v.attempt === open.attempt) &&
    confirm.rid === result.rid;
}

type Peer = {
  capabilities: readonly string[];
  platform?: 'android' | 'ios' | undefined;
  networkSources?: z.infer<typeof networkSources> | undefined;
  networkInspector?: z.infer<typeof networkReadiness> | undefined;
  bundleRevision?: string | undefined;
};
export function validNetworkSupport(peer: Peer) {
  const { capabilities, networkSources: live, networkInspector: info } = peer;
  if (capabilities.includes('network') !== !!live || (info && !live)) return false;
  const { correlation, transport } = info?.extensions ?? {};
  if ((correlation?.ready || transport?.ready) && live?.xhr !== 'ready') return false;
  if (correlation?.ready && ((correlation.sources.includes('react') && !capabilities.includes('react')) ||
      (correlation.measures.includes('press') && (!capabilities.includes('press') || !capabilities.includes('react')))))
    return false;
  return !transport?.ready || !peer.platform ||
    transport.sources[0] === (peer.platform === 'android' ? 'okhttp' : 'urlSession');
}

export function checkedNetworkLog(peer: Peer, value: unknown): SessionNetworkResult {
  const parsed = sessionNetworkResult.safeParse(value);
  const live = peer.networkSources;
  if (!parsed.success || !live || !validNetworkSupport(peer) ||
      Buffer.byteLength(JSON.stringify(parsed.data)) > networkLimits.logBytes) throw new AppError('BAD_RESPONSE');
  const log = parsed.data;
  if ((live.xhr === 'ready') !== (log.source === 'xhr' || log.source === 'mixed') ||
      (live.fetch === 'ready') !== (log.source === 'fetch' || log.source === 'mixed') ||
      log.requests.some(r => live[r.via] !== 'ready' || (r.delegated && live.xhr !== 'ready') ||
        (r.headers && !peer.networkInspector?.fields.includes('headers')) ||
        (r.revision && r.revision !== peer.bundleRevision))) throw new AppError('BAD_RESPONSE');
  return log;
}

export function checkIntent(peer: Peer, q: InspectorCommand) {
  const info = peer.networkInspector;
  if (!info || !validNetworkSupport(peer)) throw new AppError('UNSUPPORTED');
  const requested = q.action === 'start' ? q.extensions : q.action === 'get' ? q.selection.include ?? [] : [];
  for (const name of requested) {
    const ready = name === 'correlation' || name === 'transport' ? info.extensions?.[name]?.ready : info.fields.includes(name);
    if (!ready) throw new AppError('UNSUPPORTED');
  }
}

function validPage(q: Extract<InspectorCommand, { action: 'list' }>, p: Extract<InspectorResult, { action: 'list' }>) {
  if (p.mode !== q.mode || p.rows.length > q.limit || p.next < q.after || (p.hasMore && p.next === q.after) ||
      (q.through !== undefined && p.through !== q.through)) return false;
  if (p.mode === 'snapshot' && new Set(p.rows.map(r => r.id)).size !== p.rows.length) return false;
  let previous = q.after;
  for (const row of p.rows) {
    const position = p.mode === 'snapshot' ? row.startSeq : row.seq;
    if (position <= previous || position > p.next) return false;
    previous = position;
  }
  return true;
}

export function checkedResult(peer: Peer, q: InspectorCommand, value: unknown, requestId: string): InspectorResult {
  checkIntent(peer, q);
  const parsed = inspectorResult.safeParse(value);
  const bad = () => new AppError('BAD_RESPONSE', inspectorWrite(q) ? 'unknown' : 'rejected');
  if (!parsed.success || Buffer.byteLength(JSON.stringify(parsed.data)) > networkLimits.responseBytes) throw bad();
  const result = parsed.data;
  if (result.action !== q.action || ('generation' in q && q.generation !== undefined && q.generation !== result.generation) ||
      (result.action === 'start' && result.traceId !== requestId) ||
      (q.action === 'stop' && result.action === 'stop' && q.traceId && q.traceId !== result.traceId) ||
      (q.action === 'list' && result.action === 'list' && !validPage(q, result))) throw bad();
  const rows = result.action === 'get' ? [result.row] : result.action === 'list' ? result.rows : [];
  for (const row of rows) {
    if (peer.networkSources?.[row.source] !== 'ready' || (row.delegated && peer.networkSources.xhr !== 'ready')) throw bad();
  }
  if (q.action === 'get' && result.action === 'get') {
    const { row, sections: s } = result;
    const live = peer.networkInspector!;
    const include = q.selection.include ?? live.fields;
    if (row.id !== q.rowId || Object.keys(s).some(k => !include.some(name => name === k)) ||
        include.some(name => s[name] === undefined) ||
        (s.initiator?.revision && s.initiator.revision !== peer.bundleRevision) ||
        (s.timing && (s.timing.sendMs !== row.ms || s.timing.loadendMs !==
          (row.durationMs === undefined ? undefined : row.ms + row.durationMs))) ||
        (s.request && s.request.state !== row.request.state) || (s.response && s.response.state !== row.response.state) ||
        (row.source === 'fetch' && !row.delegated && [s.correlation, s.transport].some(
          v => v && (v.state !== 'unavailable' || v.reason !== 'notApplicable')))) throw bad();
    const graph = s.correlation;
    if (graph && 'nodes' in graph) {
      const ready = live.extensions?.correlation;
      for (const node of graph.nodes) {
        if (!ready?.ready || !ready.measures.includes(node.kind === 'action' ? 'press' : node.kind) ||
            (node.kind === 'send' && node.ms !== row.ms) ||
            (node.kind === 'loadend' && (row.durationMs === undefined ||
              Math.abs(node.ms - (row.ms + row.durationMs)) > 1e-6))) throw bad();
      }
    }
    if (s.transport && 'transactions' in s.transport) {
      const ready = live.extensions?.transport;
      for (const item of [...s.transport.transactions, ...s.transport.connections]) {
        if (item.metrics.some(m => !ready?.ready || ready.sources[0] !== m.source || !ready.measures.includes(m.name)))
          throw bad();
      }
    }
  }
  return result;
}

export type NetworkSummary = Omit<z.infer<typeof summary>, 'id'> & { ref: string };
export type NetworkDetails = NetworkSummary & { sections: z.infer<typeof networkSections> };
export type NetworkLoss = { lost: number; evicted: number; dropped: number };
export type NetworkPage = NetworkLoss & { rows: NetworkSummary[]; cursor: string; hasMore: boolean };
export type NetworkChange = NetworkLoss & { row: NetworkSummary; cursor: string };
export type NetworkWaterfall = NetworkLoss & { rows: (NetworkSummary & { offsetMs: number; overlaps: string[] })[] };
type Read = { timeoutMs?: number; signal?: AbortSignal };
export type NetworkFilters = z.infer<typeof networkFilters>;
export type NetworkRead = NetworkFilters & Read & { since?: string };
export type NetworkGet = z.infer<typeof networkSelection> & Read;
export type NetworkStart = z.infer<typeof networkStart> & Read;
export interface NetworkInspector {
  start(options: NetworkStart): Promise<{ id: string; cursor: string }>;
  list(options?: NetworkRead & { limit?: number }): Promise<NetworkPage>;
  get(ref: string, options?: NetworkGet): Promise<NetworkDetails>;
  wait(options?: NetworkRead): Promise<NetworkSummary & NetworkLoss>;
  watch(options?: NetworkRead): AsyncIterable<NetworkChange>;
  waterfall(options?: NetworkRead): Promise<NetworkWaterfall>;
  stop(id?: string, options?: Read): Promise<{ stopped: true }>;
  clear(options?: Read): Promise<{ cleared: true }>;
}
