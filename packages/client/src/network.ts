import { z } from 'zod';
import { source } from './devtools.js';
import { headerName, httpMethod, jsonPointer, networkLimits as limits, policyName, queryName, safeNetworkUrl } from './network-policy.js';

import { extensions, extension, extensionReadiness, correlation, transport } from './network-trace.js';
export * from './network-trace.js';
export { networkLimits, networkPolicy, networkPolicyV4, networkRoute, networkResponseRoute, jsonPointer, type NetworkPolicy } from './network-policy.js';

const count = z.int().nonnegative();
const ms = z.number().nonnegative();
const status = z.int().min(100).max(599);
const fields = z.enum(['headers', 'request', 'response', 'initiator', 'timing']);
const include = z.array(fields).min(1).max(5).refine(values => new Set(values).size === values.length);
export const networkReadiness = z.strictObject({
  policy: policyName, fields: include,
});
export const networkReadinessV4 = networkReadiness.extend({ extensions: extensionReadiness });
export type NetworkStatus = z.infer<typeof networkReadiness> & { extensions?: z.infer<typeof extensionReadiness> } & { limits: typeof limits };
export const networkStart = z.strictObject({
  capture: z.literal('details'), policy: policyName,
  durationMs: z.int().min(1).max(limits.maxDurationMs).optional(),
});
export const networkFilters = z.strictObject({
  method: httpMethod.optional(), status: z.union([status, z.enum(['1xx', '2xx', '3xx', '4xx', '5xx'])]).optional(),
  url: z.string().min(1).max(512).optional(), failed: z.boolean().optional(),
  pending: z.boolean().optional(), slowerThanMs: ms.optional(),
});
export const networkSelection = z.union([
  z.strictObject({ include: include.optional() }),
  z.strictObject({ section: z.enum(['request', 'response']), select: jsonPointer }),
]);

export const networkStartV4 = networkStart.extend({ extensions: extensions.optional() });
export const networkFiltersV4 = networkFilters.extend({ actionId: z.uuid().optional() });
export const networkSelectionV4 = z.union([
  z.strictObject({ include: z.array(z.union([fields, extension])).min(1).max(7)
    .refine(v => new Set(v).size === v.length).optional() }),
  networkSelection.options[1],
]);

const text = z.string().max(limits.stringBytes).refine(v => Buffer.byteLength(v) <= limits.stringBytes);
const scalar = z.union([text, z.number(), z.boolean(), z.null()]);
const projection = z.array(z.strictObject({ pointer: jsonPointer, value: scalar })).max(64)
  .refine(items => new Set(items.map(item => item.pointer)).size === items.length);
const preview = projection.refine(value => Buffer.byteLength(JSON.stringify(value)) <= limits.previewBytes);
const dataState = z.enum([
  'pending', 'ready', 'empty', 'denied', 'notRequested', 'missing', 'unsupported', 'tooLarge', 'invalid',
  'interrupted', 'unavailable', 'overloaded', 'timeout', 'failed', 'evicted',
]);
const size = z.strictObject({ bytes: count, method: z.enum(['blob', 'utf8']) });
const info = z.strictObject({ state: dataState, size: size.optional(), truncated: z.boolean().optional() })
  .refine(v => v.state !== 'notRequested' || (!v.size && !v.truncated));
const summary = z.strictObject({
  method: httpMethod, state: z.enum(['pending', 'done', 'error', 'abort', 'timeout', 'interrupted']),
  status: status.optional(), ms, durationMs: ms.optional(), source: z.literal('xhr'),
  // Render the configured template only. Dynamic segments and query values never enter the URL.
  url: safeNetworkUrl.optional(), request: info, response: info,
});
export const networkRow = summary.extend({
  id: z.int().positive(), startSeq: z.int().positive(), seq: z.int().positive(),
}).refine(row => row.startSeq <= row.seq && (row.state !== 'pending' ||
  (row.durationMs === undefined && row.status === undefined)));
const body = z.strictObject({ preview: preview.optional(), body: projection.optional() });
const headers = z.array(z.strictObject({
  name: headerName, value: text, merged: z.boolean().optional(),
})).max(limits.headers);
const location = source.refine(s => !/[\x00-\x1f\x7f]/.test(s.file));
export const networkSections = z.strictObject({
  query: z.array(z.strictObject({ name: queryName, value: text })).max(64).optional(),
  headers: z.strictObject({ request: headers, response: headers }).optional(),
  request: body.optional(), response: body.optional(),
  initiator: z.strictObject({
    source: location.optional(), frames: z.array(location).max(limits.frames).optional(),
    reason: z.enum(['unavailable', 'noMap', 'staleMap', 'noFrames', 'denied', 'disabled']).optional(),
  }).refine(i => !!(i.source || i.frames?.length || i.reason)).optional(),
  timing: z.strictObject({ sendMs: ms, loadendMs: ms.optional() })
    .refine(t => t.loadendMs === undefined || t.loadendMs >= t.sendMs).optional(),
});
export const networkSectionsV4 = networkSections.extend({
  correlation: correlation.optional(), transport: transport.optional(),
});
export type NetworkSummary = z.infer<typeof summary> & { ref: string };
export type NetworkDetails = NetworkSummary & { sections: z.infer<typeof networkSectionsV4> };
export type NetworkLoss = { lost: number; evicted: number; dropped: number };
export type NetworkPage = NetworkLoss & { rows: NetworkSummary[]; cursor: string; hasMore: boolean };
export type NetworkChange = NetworkLoss & { row: NetworkSummary; cursor: string };
export type NetworkWaterfall = NetworkLoss & {
  rows: (NetworkSummary & { offsetMs: number; overlaps: string[] })[];
};
type Read = { timeoutMs?: number; signal?: AbortSignal };
export type NetworkFilters = z.infer<typeof networkFiltersV4>;
export type NetworkRead = NetworkFilters & Read & { since?: string };
export type NetworkGet = z.infer<typeof networkSelectionV4> & Read;
export type NetworkStart = z.infer<typeof networkStartV4> & Read;
export interface NetworkInspector {
  start(options: NetworkStart): Promise<{ id: string; cursor: string }>;
  list(options?: NetworkRead & { limit?: number }): Promise<NetworkPage>;
  get(ref: string, options?: NetworkGet): Promise<NetworkDetails>;
  wait(options?: NetworkRead): Promise<NetworkSummary & NetworkLoss>;
  watch(options?: NetworkRead): AsyncIterable<NetworkChange>;
  waterfall(options?: NetworkRead): Promise<NetworkWaterfall>;
  stop(id?: string, options?: Read): Promise<{ stopped: true }>;
  clear(options: { details: true } & Read): Promise<{ cleared: true }>;
}
