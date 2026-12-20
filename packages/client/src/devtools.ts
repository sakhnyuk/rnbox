import { z } from 'zod';

// Shared wire types only. No React, native bridge or Metro dependencies in the daemon.
const count = z.int().nonnegative();
const positive = z.int().positive();
const ms = z.number().nonnegative();
const name = z.string().regex(/\S/).max(256);
const reason = name.optional();
const tag = positive.max(2147483647);
export const source = z.strictObject({
  file: z.string().min(1).max(512).refine(s => !/^(?:\/|\w+:)|(?:^|\/)\.\.(?:\/|$)|[\\?#]/.test(s)),
  line: positive, column: positive,
});
export const evidence = z.enum(['yes', 'no', 'unknown']);
export const route = z.strictObject({
  source: z.enum(['react', 'native', 'fabric']), name: name.optional(), reason,
}).refine(r => !!r.name || !!r.reason);
const component = z.strictObject({ name, source: source.optional() });
export const owner = z.strictObject({ components: z.array(component).max(32), reason });
export const owners = z.strictObject({
  commitSeq: count, owners: z.array(owner.extend({ tag })).max(512), route: route.optional(), omitted: count, reason,
}).refine(r => new Set(r.owners.map(o => o.tag)).size === r.owners.length);

const scalar = z.string().max(256);
const fields = z.array(z.strictObject({ name, value: scalar })).max(64);
const change = z.strictObject({ name, before: scalar, after: scalar });
const summary = z.strictObject({ seq: count, ms, durationMs: ms.optional() });
const react = z.strictObject({
  source: z.literal('react'), commitSeq: count, omitted: count, reason,
  components: z.array(component.extend({
    id: positive, parentId: positive.optional(), fabricTag: tag.optional(),
    props: fields.optional(), styles: fields.optional(), hooks: fields.optional(), context: fields.optional(),
    changes: z.array(change).max(64).optional(), baseline: z.boolean().optional(), reason,
  })).max(512),
  commits: z.array(summary).max(100).optional(),
});
const profile = z.strictObject({
  source: z.literal('react'), active: z.boolean(), timing: z.boolean(), commits: count,
  inclusiveMs: ms.optional(), scanMs: ms, dropped: count, omitted: count, reason,
  top: z.array(component.extend({ renders: count, inclusiveMs: ms, selfMs: ms })).max(10),
}).refine(p => p.timing || (p.inclusiveMs === undefined && !p.top.length && !!p.reason));
const method = z.enum(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'OTHER']);
const state = z.enum(['pending', 'done', 'error', 'abort', 'timeout']);
const status = count.max(599);
const network = z.strictObject({
  source: z.literal('xhr'), dropped: count, pendingRequests: count, reason,
  requests: z.array(z.strictObject({
    id: positive, method, state, status: status.optional(), ms, durationMs: ms.optional(),
    source: source.optional(), actionId: name.optional(),
  })).max(100),
});
const kind = z.enum(['press', 'fill', 'back']);
const event = z.strictObject({
  seq: count, ms, type: z.enum(['action', 'handler', 'dispatch', 'request', 'response', 'commit']),
  actionId: name.optional(), kind: kind.optional(), tag: tag.optional(), source: source.optional(),
  requestId: positive.optional(), method: method.optional(), status: status.optional(), state: state.optional(),
  commitSeq: count.optional(), durationMs: ms.optional(), omitted: count.optional(),
  components: z.array(component.extend({
    id: positive, phase: z.enum(['mount', 'update', 'unmount']), changes: z.array(change).max(64).optional(),
  })).max(40).optional(),
});
const trace = z.strictObject({
  source: z.literal('react'), recordingId: name, events: z.array(event).max(200), profile,
  pendingRequests: count, pendingHandlers: count, dropped: count, omitted: count, reason,
});
export const results = { react, profile, network, trace };
export const reactOptions = { component: name.optional() };
export const profileOptions = { mode: z.enum(['start', 'read', 'stop']) };
export const networkOptions = { mode: z.enum(['read', 'clear']) };
export const traceOptions = { ...profileOptions, recordingId: name, actionId: name };
export const diagnostics = z.strictObject({
  stage: name, matches: count.optional(), revision: positive.optional(), pendingRequests: count.optional(),
  pendingHandlers: count.optional(), actionId: name.optional(), conditionObserved: evidence.optional(),
});

const call = { id: name, timeoutMs: positive.max(2147483647) };
const action = { actionId: name, kind, tag: tag.optional() };
export const bridgeRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({ ...call, op: z.literal('owners'), tags: z.array(tag).max(512).refine(a => new Set(a).size === a.length) }),
  z.strictObject({ ...call, op: z.literal('react'), tag: tag.optional(), ...reactOptions }),
  z.strictObject({ ...call, op: z.literal('profile'), ...profileOptions }),
  z.strictObject({ ...call, op: z.literal('network'), ...networkOptions }),
  z.strictObject({ ...call, op: z.literal('trace'), ...traceOptions }),
  z.strictObject({ ...call, op: z.literal('beginAction'), ...action }),
  z.strictObject({ ...call, op: z.literal('endAction'), ...action, cancel: z.literal(true).optional() }),
]).refine(r => !('kind' in r) || (r.kind === 'back') === (r.tag === undefined));
export type BridgeRequest = z.infer<typeof bridgeRequestSchema>;

const bridgeResults = {
  ...results, owners,
  beginAction: z.strictObject({ armed: z.boolean(), reason }),
  endAction: z.strictObject({ handlerDelivered: evidence, source: z.literal('react'), reason }),
};

export function bridgeReplyFor(request: BridgeRequest) {
  const id = z.literal(request.id);
  return z.discriminatedUnion('ok', [
    z.strictObject({ id, ok: z.literal(true), result: bridgeResults[request.op] }),
    z.strictObject({ id, ok: z.literal(false), code: z.enum([
      'UNSUPPORTED', 'NOT_FOUND', 'AMBIGUOUS', 'STALE_REF', 'SESSION_BUSY', 'TIMEOUT', 'HOST_ERROR',
    ]), reason: name }),
  ]).refine(reply => Buffer.byteLength(JSON.stringify(reply)) <= 256 * 1024);
}
