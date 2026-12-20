import { z } from 'zod';

export const traceLimits = Object.freeze({
  nodes: 32, edges: 48, transactions: 8, connections: 8, marks: 64,
  pending: 32, queueBytes: 256 * 1024, settleMs: 3000,
});
export const extension = z.enum(['correlation', 'transport']);
export type NetworkExtension = z.infer<typeof extension>;
export const extensions = z.array(extension).min(1).max(2).refine(a => new Set(a).size === a.length);
const count = z.int().nonnegative();
const positive = z.int().positive();
const ms = z.number().min(0).max(Number.MAX_SAFE_INTEGER);
const reason = z.enum(['notObserved', 'notApplicable', 'reused', 'cache', 'unsupported', 'ambiguous',
  'clockInvalid', 'dropped', 'cancelled', 'timeout', 'policy', 'contextLost', 'missingHandler', 'conflict',
  'stale', 'interrupted', 'disabled', 'unavailable']);
const absent = z.union([
  z.strictObject({ state: z.literal('pending'), dropped: z.literal(0) }),
  z.strictObject({ state: z.literal('denied'), reason: z.literal('policy'), dropped: z.literal(0) }),
  z.strictObject({ state: z.enum(['unavailable', 'interrupted', 'partial']), reason, dropped: count }),
]);
const observation = z.strictObject({
  state: z.enum(['ready', 'partial']), dropped: count, reason: reason.optional(),
}).refine(v => v.state === 'ready' ? !v.reason && !v.dropped : !!v.reason);

const node = z.discriminatedUnion('kind', [
  z.strictObject({ id: positive, ms, kind: z.literal('action'), source: z.literal('press'), actionId: z.uuid() }),
  z.strictObject({ id: positive, ms, kind: z.literal('handler'), source: z.literal('fabric') }),
  z.strictObject({ id: positive, ms, kind: z.enum(['send', 'loadend']), source: z.literal('xhr') }),
  z.strictObject({ id: positive, ms, kind: z.literal('dispatch'), source: z.literal('react') }),
  z.strictObject({ id: positive, ms, kind: z.literal('commit'), source: z.literal('react'), commitSeq: positive }),
]);
const edge = z.strictObject({
  from: positive, to: positive, level: z.enum(['direct', 'observed', 'temporal', 'unknown']),
  basis: z.enum(['pressTicket', 'synchronousHandler', 'sameXhrAttempt', 'sameClock', 'callback', 'none']),
  reason: reason.optional(),
});
const transitions = ['action/handler', 'handler/send', 'send/loadend', 'loadend/dispatch',
  'loadend/commit', 'send/commit', 'dispatch/commit', 'handler/dispatch'];
const kind = z.enum(['action', 'handler', 'send', 'loadend', 'dispatch', 'commit']);
const gap = z.strictObject({ fromKind: kind, toKind: kind, reason })
  .refine(g => transitions.includes(g.fromKind + '/' + g.toKind));
const graph = observation.safeExtend({
  clock: z.literal('jsPerformance'), observedThroughMs: ms,
  nodes: z.array(node).min(1).max(traceLimits.nodes), edges: z.array(edge).max(traceLimits.edges),
  gaps: z.array(gap).max(traceLimits.edges),
}).refine(g => {
  const byId = new Map(g.nodes.map(n => [n.id, n]));
  if (byId.size !== g.nodes.length || g.nodes.some(n => n.ms > g.observedThroughMs) ||
      g.edges.length + g.gaps.length > traceLimits.edges || (g.state === 'ready' && g.gaps.length)) return false;
  const seen = new Set<string>();
  for (const key of ['action', 'handler', 'send', 'loadend']) {
    const n = g.nodes.filter(v => v.kind === key).length;
    if (n > 1 || (key === 'send' && !n)) return false;
  }
  const start = g.nodes.find(n => n.kind === 'action') ?? g.nodes.find(n => n.kind === 'handler') ??
    g.nodes.find(n => n.kind === 'send')!;
  if (g.nodes.some(n => n.ms < start.ms)) return false;
  if (g.reason === 'policy' && (g.nodes.some(n => !['action','handler','send'].includes(n.kind)) ||
      !g.gaps.some(v => v.fromKind === 'send' && v.toKind === 'loadend' && v.reason === 'policy'))) return false;
  const commits = g.nodes.filter(n => n.kind === 'commit').sort((a,b) => a.commitSeq - b.commitSeq);
  if (commits.some((n,i) => i && (n.commitSeq === commits[i-1]!.commitSeq || n.ms < commits[i-1]!.ms))) return false;
  for (const e of g.edges) {
    const from = byId.get(e.from), to = byId.get(e.to);
    const key = e.from + '/' + e.to;
    if (!from || !to || from.ms > to.ms || seen.has(key)) return false;
    seen.add(key);
    const pair = from.kind + '/' + to.kind;
    if (!transitions.includes(pair)) return false;
    if (e.level === 'direct') {
      if (e.reason || !['action/handler/pressTicket', 'handler/send/synchronousHandler',
        'send/loadend/sameXhrAttempt'].includes(pair + '/' + e.basis)) return false;
    } else if (e.level === 'observed') {
      if (e.reason || e.basis !== 'callback' || pair !== 'handler/dispatch') return false;
    } else if (!e.reason || e.basis !== (e.level === 'temporal' ? 'sameClock' : 'none')) return false;
  }
  const direct = (basis: z.infer<typeof edge>['basis']) => g.edges.some(e => e.level === 'direct' && e.basis === basis);
  const gaps = new Set(g.gaps.map(v => v.fromKind + '/' + v.toKind));
  return gaps.size === g.gaps.length &&
    g.gaps.every(v => !g.edges.some(e => byId.get(e.from)?.kind === v.fromKind && byId.get(e.to)?.kind === v.toKind)) &&
    (!g.nodes.some(n => n.kind === 'action') || (direct('pressTicket') && direct('synchronousHandler'))) &&
    (!g.nodes.some(n => n.kind === 'loadend') || direct('sameXhrAttempt'));
});
export const correlation = z.union([absent, graph]);
export type Correlation = z.infer<typeof correlation>;
export function directAction(section?: Correlation) {
  // Validated graphs contain an action only for a continuous direct path to the sole send.
  if (section && 'nodes' in section) return section.nodes.find(n => n.kind === 'action')?.actionId;
}

const sources = z.enum(['okhttp', 'urlSession']);
const clocks = z.enum(['elapsedNanos', 'transactionDates']);
const intervals = {
  okhttp: {
    dns: ['dnsStart/dnsEnd'], connect: ['connectStart/connectEnd', 'connectStart/connectFailed'],
    tls: ['secureConnectStart/secureConnectEnd'],
    send: ['requestHeadersStart/requestBodyEnd', 'requestHeadersStart/requestHeadersEnd'],
    waitForHeaders: ['requestBodyEnd/responseHeadersStart', 'requestHeadersEnd/responseHeadersStart'],
    headers: ['responseHeadersStart/responseHeadersEnd'], bodyRead: ['responseBodyStart/responseBodyEnd'],
  },
  urlSession: {
    dns: ['domainLookupStartDate/domainLookupEndDate'], connect: ['connectStartDate/connectEndDate'],
    tls: ['secureConnectionStartDate/secureConnectionEndDate'], send: ['requestStartDate/requestEndDate'],
    waitForResponse: ['requestEndDate/responseStartDate'], response: ['responseStartDate/responseEndDate'],
  },
} as const;
const sizes = {
  okhttp: { requestBody: 'requestBodyEnd', responseBody: 'responseBodyEnd' },
  urlSession: { requestBody: 'countOfRequestBodyBytesSent', responseBody: 'countOfResponseBodyBytesReceived',
    responseDecoded: 'countOfResponseBodyBytesAfterDecoding', requestHeaders: 'countOfRequestHeaderBytesSent',
    responseHeaders: 'countOfResponseHeaderBytesReceived' },
} as const;
const measure = z.enum(['dns', 'connect', 'tls', 'send', 'waitForHeaders', 'waitForResponse', 'headers', 'bodyRead',
  'response', 'requestBody', 'responseBody', 'responseDecoded', 'requestHeaders', 'responseHeaders']);
function supported(source: keyof typeof intervals, name: string) {
  return Object.hasOwn(intervals[source], name) || Object.hasOwn(sizes[source], name);
}
const metric = z.union([
  z.strictObject({ name: measure, source: sources, state: z.literal('unavailable'), reason }),
  z.discriminatedUnion('unit', [
    z.strictObject({ name: measure, source: sources, state: z.literal('ready'), unit: z.literal('ms'),
      clock: clocks, from: z.string().max(32), to: z.string().max(32), startMs: ms, endMs: ms,
      quality: z.enum(['measured', 'proxy']) }),
    z.strictObject({ name: measure, source: sources, state: z.literal('ready'), unit: z.literal('bytes'),
      counter: z.string().max(64), bytes: count, quality: z.literal('measured') }),
  ]),
]).refine(m => {
  if (!supported(m.source, m.name)) return false;
  if (m.state === 'unavailable') return true;
  if (m.unit === 'bytes') return Reflect.get(sizes[m.source], m.name) === m.counter;
  const pairs: readonly string[] | undefined = Reflect.get(intervals[m.source], m.name);
  return !!pairs?.includes(m.from + '/' + m.to) && m.startMs <= m.endMs &&
    m.clock === (m.source === 'okhttp' ? 'elapsedNanos' : 'transactionDates') &&
    m.quality === (m.name.startsWith('wait') ? 'proxy' : 'measured');
});
const ordinal = positive.max(8);
const metrics = z.array(metric).max(traceLimits.marks)
  .refine(list => new Set(list.map(m => m.name)).size === list.length);

// Compare phases within one exchange only. Parallel connections have independent timelines.
function ordered(list: z.infer<typeof metrics>) {
  const order = ['send','waitForHeaders','waitForResponse','headers','bodyRead','response'];
  const spans = list.filter(m => m.state === 'ready' && m.unit === 'ms')
    .sort((a,b) => order.indexOf(a.name) - order.indexOf(b.name));
  return spans.every((span, i) => {
    const previous = spans[i - 1];
    if (!previous) return true;
    if (previous.to === span.from) return previous.endMs === span.startMs;
    if (previous.name === 'send' && span.name.startsWith('wait')) return false;
    return previous.endMs <= span.startMs;
  });
}
const connection = z.strictObject({
  ordinal, outcome: z.enum(['connected', 'failed', 'cancelled', 'unknown']), metrics,
});
const transaction = z.strictObject({
  ordinal, kind: z.enum(['initial', 'redirect', 'retry', 'unknown']),
  basis: z.enum(['firstExchange', 'redirect', 'retry', 'unknown']),
  outcome: z.enum(['completed', 'failed', 'cancelled', 'unknown']),
  protocol: z.enum(['http1', 'http2', 'http3', 'unknown']), reuse: z.enum(['new', 'reused', 'unknown']),
  cache: z.enum(['hit', 'miss', 'revalidated', 'unknown']),
  connectionOrdinals: z.array(ordinal).max(traceLimits.connections), metrics,
}).refine(t => ordered(t.metrics) && t.basis === (t.kind === 'initial' ? 'firstExchange' : t.kind) &&
  (t.kind !== 'initial' || t.ordinal === 1) && (t.ordinal > 1 || t.kind === 'initial' || t.kind === 'unknown') &&
  (!t.connectionOrdinals.length || (t.reuse !== 'reused' && t.cache !== 'hit')));
const transportData = observation.safeExtend({
  connections: z.array(connection).max(traceLimits.connections),
  transactions: z.array(transaction).max(traceLimits.transactions),
}).refine(t => {
  const used = new Set<number>();
  const all = [...t.connections, ...t.transactions].flatMap(a => a.metrics);
  if (t.reason === 'policy' || !all.length || all.some(m => m.source !== all[0]!.source) ||
      all.reduce((n,m) => n + (m.state === 'ready' && m.unit === 'ms' ? 2 : 1), 0) > traceLimits.marks) return false;
  for (const group of [t.connections, t.transactions]) {
    for (const [i, item] of group.entries()) {
      if (item.ordinal !== i + 1) return false;
      const exchange = 'connectionOrdinals' in item;
      if (item.metrics.some(m => ['connect','tls','dns'].includes(m.name) === exchange)) return false;
      if (exchange) for (const id of item.connectionOrdinals) {
        if (id > t.connections.length || used.has(id)) return false;
        used.add(id);
      }
      for (const m of item.metrics) {
        if (m.name !== 'tls' || m.state !== 'ready' || m.unit !== 'ms') continue;
        if (!item.metrics.some(c => c.name === 'connect' && c.state === 'ready' && c.unit === 'ms' &&
            c.startMs <= m.startMs && m.endMs <= c.endMs)) return false;
      }
    }
  }
  return true;
});
export const transport = z.union([absent, transportData]);
export type Transport = z.infer<typeof transport>;
const unavailable = z.strictObject({ ready: z.literal(false), reason });
function unique<T extends z.ZodType<string>>(schema: T) {
  return z.array(schema).min(1).max(16).refine(a => new Set(a).size === a.length);
}
export const extensionReadiness = z.strictObject({
  correlation: z.union([unavailable, z.strictObject({
    ready: z.literal(true), sources: unique(z.enum(['fabric','xhr','react'])),
    measures: unique(z.enum(['press','handler','send','loadend','dispatch','commit'])),
  }).refine(c => c.sources.includes('xhr') && c.measures.includes('send') &&
    (!c.measures.some(m => m === 'handler' || m === 'press') || c.sources.includes('fabric')) &&
    (!c.measures.includes('press') || c.measures.includes('handler')) &&
    (!c.measures.some(m => m === 'commit' || m === 'dispatch') || c.sources.includes('react')))]).optional(),
  transport: z.union([unavailable, z.strictObject({
    ready: z.literal(true), sources: z.tuple([sources]), measures: unique(measure),
  }).refine(t => t.measures.every(m => supported(t.sources[0],m)))]).optional(),
});
