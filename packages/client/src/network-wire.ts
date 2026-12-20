import { z } from 'zod';
import { networkSectionsV4, networkSelectionV4, networkStartV4, transport } from './network.js';
import { networkLimits as limits, networkRow, networkSections, networkSelection, networkStart } from './network.js';

const count = z.int().nonnegative();
const positive = z.int().positive();
const scope = { captureId: z.uuid(), generation: positive };
const base = { op: z.literal('networkInspector'), ...scope };
const pageMode = z.enum(['snapshot', 'changes', 'head']);
const page = z.strictObject({
  action: z.literal('list'), mode: pageMode, after: count,
  through: count.optional(), limit: positive.max(limits.pageSize),
}).refine(q => (q.through === undefined || q.after <= q.through) &&
  (q.mode !== 'head' || (q.after === 0 && q.through === undefined)));
export const inspectorCommand = z.discriminatedUnion('action', [
  networkStart.extend({ ...base, action: z.literal('start') }),
  page.safeExtend(base),
  z.strictObject({ ...base, action: z.literal('get'), rowId: positive, selection: networkSelection }),
  z.strictObject({ ...base, action: z.literal('stop') }),
  z.strictObject({ ...base, action: z.literal('clear'), details: z.literal(true) }),
]);
export type InspectorCommand = z.infer<typeof inspectorCommand>;
export const inspectorRequest = z.strictObject({
  id: z.uuid(), timeoutMs: positive.max(120000), command: inspectorCommand,
}).refine(req => JSON.stringify(req).length <= 16384);
export type InspectorRequest = z.infer<typeof inspectorRequest>;

// through is fixed at the first read. Snapshot pages advance by startSeq, changes by seq.
// A fully drained page advances to through, even after gaps or evictions.
const pageResult = z.strictObject({
  ...scope, action: z.literal('list'), mode: pageMode, active: z.boolean(),
  rows: z.array(networkRow).max(limits.pageSize), next: count, through: count, hasMore: z.boolean(),
  lost: count, evicted: count, dropped: count,
}).refine(p => p.next <= p.through && p.hasMore === (p.next < p.through) &&
  (p.mode !== 'head' || (!p.rows.length && !p.hasMore)));
export const inspectorResult = z.discriminatedUnion('action', [
  z.strictObject({ ...scope, action: z.literal('start'), cursor: z.literal(0) }),
  pageResult,
  z.strictObject({ ...scope, action: z.literal('get'), row: networkRow, sections: networkSections }),
  z.strictObject({ ...scope, action: z.literal('stop'), stopped: z.literal(true) }),
  z.strictObject({ ...scope, action: z.literal('clear'), cleared: z.literal(true) }),
]);
export type InspectorResult = z.infer<typeof inspectorResult>;
export const inspectorFailure = z.strictObject({
  id: z.uuid(), ok: z.literal(false),
  code: z.enum([
    'UNSUPPORTED', 'UNAVAILABLE', 'INVALID_REQUEST', 'SESSION_BUSY', 'BUSY', 'STALE_REF', 'STALE_CURSOR',
    'STALE_TARGET', 'NOT_FOUND', 'SECURE', 'TIMEOUT', 'DISCONNECTED', 'CLOSED', 'BAD_RESPONSE',
    'PROBE_ERROR', 'HOST_ERROR', 'EVICTED', 'EXPIRED', 'TOO_LARGE',
  ]),
  outcome: z.enum(['rejected', 'unknown']),
});
export const inspectorResponse = z.discriminatedUnion('ok', [
  z.strictObject({ id: z.uuid(), ok: z.literal(true), result: inspectorResult }),
  inspectorFailure,
]);
export type InspectorResponse = z.infer<typeof inspectorResponse>;

export function validInspectorResponse(request: InspectorRequest, value: unknown): boolean {
  const parsed = inspectorResponse.safeParse(value);
  if (!parsed.success) return false;
  const r = parsed.data;
  const q = request.command;
  if (r.id !== request.id || Buffer.byteLength(JSON.stringify(r)) + 1 > limits.responseBytes) return false;
  if (!r.ok) return r.outcome === 'rejected' || ['start', 'stop', 'clear'].includes(q.action);
  return matchesInspectorResult(q, r.result);
}

// Reuse the same correlation checks after the IPC envelope has already been validated.
export function matchesInspectorResult(q: InspectorCommandV4, result: InspectorResultV4) {
  if (result.captureId !== q.captureId || result.generation !== q.generation || result.action !== q.action)
    return false;
  if (result.action === 'list' && q.action === 'list') {
    if (result.mode !== q.mode || result.rows.length > q.limit || result.next < q.after ||
        (result.hasMore && result.next === q.after) ||
        (q.through !== undefined && result.through !== q.through)) return false;
    if (q.mode === 'snapshot' && new Set(result.rows.map(row => row.id)).size !== result.rows.length) return false;
    let previous = q.after;
    for (const row of result.rows) {
      const position = q.mode === 'snapshot' ? row.startSeq : row.seq;
      if (position <= previous || position > result.next) return false;
      previous = position;
    }
  }
  if (result.action === 'get' && q.action === 'get') {
    if (result.row.id !== q.rowId) return false;
    const selection = q.selection;
    const sections = result.sections;
    for (const side of ['request', 'response'] as const) {
      const data = sections[side];
      if (result.row[side].state !== 'ready' && (data?.preview?.length || data?.body?.length)) return false;
    }
    if ('select' in selection) {
      if (Object.keys(sections).some(key => key !== selection.section)) return false;
      const data = sections[selection.section];
      return !data?.preview && !data?.body?.some(field => field.pointer !== selection.select);
    }
    if (sections.query && !selection.include?.includes('request')) return false;
    if (!selection.include)
      return !sections.transport && !sections.correlation && !sections.headers && !sections.initiator && !sections.timing &&
        !sections.request?.body && !sections.response?.body;
    for (const key of ['headers', 'initiator', 'timing', 'request', 'response', 'correlation', 'transport'] as const)
      if (sections[key] && !selection.include.includes(key)) return false;
  }
  return true;
}

// IPC carries an intent, never a caller-supplied wire command or an implicit owner.
export const inspectorOwner = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('context'), id: z.uuid() }),
  z.strictObject({ kind: z.literal('temporary'), id: z.uuid() }),
]);
export type InspectorOwner = z.infer<typeof inspectorOwner>;
export const inspectorIntent = z.strictObject({
  expected: z.strictObject({ captureId: scope.captureId, generation: positive.optional() }).optional(),
  query: z.discriminatedUnion('action', [
    networkStart.extend({ action: z.literal('start') }),
    page,
    z.strictObject({ action: z.literal('get'), rowId: positive, selection: networkSelection }),
    z.strictObject({ action: z.literal('stop') }),
    z.strictObject({ action: z.literal('clear'), details: z.literal(true) }),
  ]),
}).refine(i => i.query.action === 'start' ? !i.expected : i.query.action !== 'get' || !!i.expected?.generation);
export type InspectorIntent = z.infer<typeof inspectorIntent>;
export function inspectorWrite(q: InspectorIntentV4['query']) {
  return q.action !== 'get' && q.action !== 'list';
}

// V4 reuses the unchanged row, pagination and mutation acknowledgements.
export const inspectorCommandV4 = z.discriminatedUnion('action', [
  networkStartV4.extend({ ...base, action: z.literal('start') }),
  page.safeExtend(base),
  z.strictObject({ ...base, action: z.literal('get'), rowId: positive, selection: networkSelectionV4 }),
  inspectorCommand.options[3], inspectorCommand.options[4],
]);
export const inspectorRequestV4 = z.strictObject({
  id: z.uuid(), timeoutMs: positive.max(120000), command: inspectorCommandV4,
}).refine(req => Buffer.byteLength(JSON.stringify(req)) <= 16384);
export const inspectorResultV4 = z.discriminatedUnion('action', [
  inspectorResult.options[0], pageResult,
  z.strictObject({ ...scope, action: z.literal('get'), row: networkRow, sections: networkSectionsV4 }),
  inspectorResult.options[3], inspectorResult.options[4],
]);
export const inspectorResponseV4 = z.discriminatedUnion('ok', [
  z.strictObject({ id: z.uuid(), ok: z.literal(true), result: inspectorResultV4 }), inspectorFailure,
]);
export const inspectorIntentV4 = z.strictObject({
  expected: inspectorIntent.shape.expected,
  requireCorrelation: z.literal(true).optional(),
  query: z.discriminatedUnion('action', [
    networkStartV4.extend({ action: z.literal('start') }), page,
    z.strictObject({ action: z.literal('get'), rowId: positive, selection: networkSelectionV4 }),
    inspectorIntent.shape.query.options[3], inspectorIntent.shape.query.options[4],
  ]),
}).refine(i => !i.requireCorrelation || i.query.action === 'list')
  .refine(i => i.query.action === 'start' ? !i.expected : i.query.action !== 'get' || !!i.expected?.generation);
export type InspectorIntentV4 = z.infer<typeof inspectorIntentV4>;
export type InspectorCommandV4 = z.infer<typeof inspectorCommandV4>;
export type InspectorRequestV4 = z.infer<typeof inspectorRequestV4>;
export type InspectorResultV4 = z.infer<typeof inspectorResultV4>;
export type InspectorResponseV4 = z.infer<typeof inspectorResponseV4>;

export function validInspectorResponseV4(request: InspectorRequestV4, value: unknown): boolean {
  const parsed = inspectorResponseV4.safeParse(value);
  if (!parsed.success || parsed.data.id !== request.id ||
      Buffer.byteLength(JSON.stringify(parsed.data)) + 1 > limits.responseBytes) return false;
  const r = parsed.data;
  return r.ok ? matchesInspectorResult(request.command, r.result)
    : r.outcome === 'rejected' || inspectorWrite(request.command);
}

// Private JS/native exchange. Instance and owner identity stay in the authenticated channel.
const attempt = { ...scope, epoch: z.uuid(), attempt: positive };
export const nativeOpen = z.strictObject({
  ...attempt, routeIndex: count.max(31), remainingMs: positive.max(limits.maxDurationMs),
});
export const nativeConfirm = z.strictObject({ ...attempt, rid: count });
export const nativeComplete = nativeConfirm.extend({ section: transport });
export const nativeRevoke = z.strictObject(attempt);
export type NativeOpen = z.infer<typeof nativeOpen>;
export type NativeConfirm = z.infer<typeof nativeConfirm>;
export type NativeComplete = z.infer<typeof nativeComplete>;
export function matchesNativeAttempt(open: NativeOpen, confirm: NativeConfirm, result: NativeComplete) {
  return [confirm,result].every(v => v.captureId === open.captureId && v.generation === open.generation &&
    v.epoch === open.epoch && v.attempt === open.attempt) && confirm.rid === result.rid;
}
