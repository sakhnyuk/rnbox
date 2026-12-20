import { imageSchema, pngSchema } from './screen-protocol.js';
import { z } from 'zod';
import { diagnostics, evidence, networkOptions, owner, profileOptions, reactOptions, results, route,
  traceOptions } from './devtools-protocol.js';

const id = z.string().regex(/\S/);
const positive = z.int().positive();
const operation = z.enum(['create', 'reset', 'destroy', 'inspect', 'press', 'fill', 'show', 'hide', 'back', 'react', 'profile', 'network', 'trace', 'screenshot', 'frame', 'cancelCapture']);
const run = { version: z.literal(1), hostRunId: id };
const target = { sessionId: id, generation: positive };
const envelope = { ...run, ...target, requestId: id };

const platformSchema = z.enum(['android', 'ios']);
export type Platform = z.infer<typeof platformSchema>;

export const helloSchema = z.strictObject({
  ...run,
  platform: platformSchema.optional(),
  buildKey: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  capabilities: z.array(z.union([operation, z.literal('diagnostics')])),
  sharedResources: z.array(id),
});
export type Hello = z.infer<typeof helloSchema>;

export const refSchema = z.strictObject({
  hostRunId: id, ...target, revision: positive, elementId: id,
});
export type ElementRef = z.infer<typeof refSchema>;

const request = { ...envelope, timeoutMs: positive.max(2_147_483_647) };
export const requestSchema = z.discriminatedUnion('op', [
  z.strictObject({ ...request, op: z.literal('create'), name: id, project: id }),
  z.strictObject({ ...request, op: z.literal(['reset', 'destroy', 'show', 'back', 'frame']) }),
  z.strictObject({ ...request, op: z.literal('hide'), temporary: z.literal(true).optional() }),
  z.strictObject({ ...request, op: z.literal('cancelCapture'), captureId: id }).refine(r => r.requestId !== r.captureId),
  z.strictObject({ ...request, op: z.literal('screenshot'), revision: positive, ref: refSchema.optional() })
    .refine(r => !r.ref || (r.ref.revision === r.revision && r.ref.hostRunId === r.hostRunId &&
      r.ref.sessionId === r.sessionId && r.ref.generation === r.generation)),
  z.strictObject({ ...request, op: z.literal('inspect'), react: z.literal(true).optional() }),
  z.strictObject({ ...request, op: z.literal('react'), ref: refSchema.optional(), ...reactOptions }),
  z.strictObject({ ...request, op: z.literal('profile'), ...profileOptions }),
  z.strictObject({ ...request, op: z.literal('network'), ...networkOptions }),
  z.strictObject({ ...request, op: z.literal('trace'), ...traceOptions }),
  z.strictObject({ ...request, op: z.literal('press'), ref: refSchema }),
  z.strictObject({ ...request, op: z.literal('fill'), ref: refSchema, text: z.string() }),
]);
export type Request = z.infer<typeof requestSchema>;

const visibility = z.enum(['visible', 'hidden', 'unknown']);
const note = id.max(256);
const fields = z.enum(['visibility', 'sessionVisibility', 'role', 'accessibilityRole', 'accessible', 'enabled',
  'occluded', 'text', 'value', 'frame', 'react', 'secure', 'fabricTag']);
const sources = z.enum(['native', 'fabric', 'react', 'js']);
export const treeSchema = z.strictObject({
  revision: positive,
  source: z.enum(['react', 'fabric', 'native']),
  route: route.optional(), windowVisible: evidence.optional(), commitSeq: z.int().nonnegative().optional(),
  reactReason: note.optional(), omitted: z.int().nonnegative().optional(),
  nodes: z.array(z.strictObject({
    elementId: id,
    role: id,
    testID: id.optional(),
    text: z.string().optional(),
    visibility, sessionVisibility: visibility.optional(), fabricTag: positive.max(2147483647).optional(),
    enabled: evidence.optional(), accessible: evidence.optional(), occluded: evidence.optional(),
    accessibilityRole: note.optional(), secure: z.boolean().optional(), value: z.string().optional(),
    frame: z.strictObject({ x: z.number(), y: z.number(), width: z.number().nonnegative(),
      height: z.number().nonnegative(), unit: z.enum(['dp', 'pt']) }).optional(),
    react: owner.optional(), sources: z.partialRecord(fields, sources).optional(),
    reasons: z.partialRecord(fields, note).optional(),
  }).refine(n => !n.secure || (n.text === undefined && n.value === undefined && n.react === undefined))),
}).refine(tree => new Set(tree.nodes.map(node => node.elementId)).size === tree.nodes.length,
  'Duplicate elementId in tree');

const signals = z.enum(['handlerDelivered', 'changeObserved', 'nativeConfirmed']);
export const actionSchema = z.strictObject({
  method: z.enum(['js', 'native']),
  handlerDelivered: evidence,
  changeObserved: evidence,
  nativeConfirmed: evidence,
  sources: z.partialRecord(signals, sources).optional(), reasons: z.partialRecord(signals, note).optional(),
});
export type Action = z.infer<typeof actionSchema>;

export const failureSchema = z.strictObject({
  ...envelope, op: operation, ok: z.literal(false),
  error: z.strictObject({
    code: z.enum(['UNSUPPORTED', 'STALE_SESSION', 'STALE_REF', 'STALE_TREE', 'WINDOW_BUSY', 'SESSION_BUSY', 'TIMEOUT',
      'NOT_FOUND', 'AMBIGUOUS', 'HOST_ERROR', 'DUPLICATE_REQUEST', 'CANCELLED']),
    reason: id, diagnostics: diagnostics.optional(),
    outcome: z.enum(['rejected', 'unknown']),
  }),
});
export type Failure = z.infer<typeof failureSchema>;

const success = { ...envelope, ok: z.literal(true) };
export const responseSchema = z.union([
  failureSchema,
  z.strictObject({ ...success, op: z.literal(['create', 'destroy', 'show', 'hide', 'frame']) }),
  z.strictObject({ ...success, op: z.literal('cancelCapture'), captureId: id }),
  z.strictObject({ ...success, op: z.literal('screenshot'), image: imageSchema, png: pngSchema }),
  z.strictObject({ ...success, op: z.literal('reset'), nextGeneration: positive }),
  z.strictObject({ ...success, op: z.literal('inspect'), tree: treeSchema }),
  z.strictObject({ ...success, op: z.literal('react'), react: results.react }),
  z.strictObject({ ...success, op: z.literal('network'), network: results.network }),
  z.strictObject({ ...success, op: z.literal('profile'), profile: results.profile }),
  z.strictObject({ ...success, op: z.literal('trace'), trace: results.trace }),
  z.strictObject({ ...success, op: z.literal(['press', 'fill', 'back']), action: actionSchema }),
]);
export type Response = z.infer<typeof responseSchema>;

export function metroUrl(platform: Platform, port: number) {
  const host = platform === 'ios' ? '127.0.0.1' : '10.0.2.2';
  return `http://${host}:${port}/index.bundle?platform=${platform}&dev=true&minify=false&lazy=false`;
}

export function hostCommandFor(platform: Platform = 'android') {
  const runtime = z.strictObject({
    bundleUrl: z.string().refine(url => {
      const port = Number(/:(\d{1,5})\//.exec(url)?.[1]);
      return port > 0 && port <= 65535 && url === metroUrl(platform, port);
    }, 'Invalid Metro URL for host platform'),
    componentName: id,
  });
  return z.strictObject({ request: requestSchema, runtime: runtime.optional() }).refine(
    ({ request, runtime }) => (request.op === 'create' || request.op === 'reset') === (runtime !== undefined),
    'Only create and reset require runtime');
}

export const hostCommandSchema = hostCommandFor();
export type HostCommand = z.infer<typeof hostCommandSchema>;
export type Runtime = NonNullable<HostCommand['runtime']>;
