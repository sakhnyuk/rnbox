import { z } from 'zod';
import { action, eventPage, label, pageOptions, profileResult } from './app.js';
import { evidence, owners as devOwners, networkOptions, profileOptions, results } from './devtools.js';
import { inspectorCommand, inspectorWrite, sessionNetworkResult } from './network-local.js';

export const owners = devOwners.refine(r => r.owners.length === 1);
const uuid = z.uuid();
const tag = z.int().positive().max(2147483647);
export const reference = z.strictObject({
  runtime: uuid,
  root: uuid,
  element: uuid,
  testID: label,
  tag: tag.optional(),
});
export type Reference = z.infer<typeof reference>;
export const node = reference
  .omit({ runtime: true })
  .extend({
    type: label,
    testID: label.optional(),
    secure: z.boolean().optional(),
    enabled: evidence.optional(),
    visibility: z.enum(['visible', 'hidden', 'unknown']).optional(),
    text: z.string().max(2048).optional(),
    value: z.string().max(2048).optional(),
  })
  .refine((n) => !n.secure || (n.text === undefined && n.value === undefined));
export const snapshot = z
  .strictObject({
    appState: z.string().max(32).nullable(),
    nodes: z.array(node).max(10000),
  })
  .refine(
    (t) =>
      new Set(t.nodes.map((n) => n.element)).size === t.nodes.length &&
      t.nodes.every((n) => n.root === t.nodes[0]?.root),
  );
export const command = z.union([inspectorCommand, z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('inspect') }),
  z.strictObject({ op: z.enum(['press', 'owners']), ref: reference }),
  z.strictObject({ op: z.literal('fill'), ref: reference, value: z.string().max(2048) }),
  z.strictObject({ op: z.literal('react'), ref: reference.optional() }),
  z.strictObject({ op: z.literal('network'), ...networkOptions }),
  z.strictObject({ op: z.literal('profile'), ...profileOptions }),
  pageOptions.extend({ op: z.enum(['logs', 'errors']) }),
])]);
export type Command = z.infer<typeof command>;
export const reply = {
  inspect: snapshot,
  press: action.extend({ actionId: uuid.optional() }),
  fill: action,
  owners,
  react: results.react,
  network: sessionNetworkResult,
  profile: profileResult,
  logs: eventPage,
  errors: eventPage,
};
export type Reply = { [K in keyof typeof reply]: z.infer<(typeof reply)[K]> };
export const failure = z.strictObject({
  id: uuid,
  ok: z.literal(false),
  code: z.enum([
    'VERSION_MISMATCH', 'EXPIRED', 'EVICTED', 'TOO_LARGE', 'CANCELLED',
    'NO_ROOT',
    'AMBIGUOUS_ROOT',
    'STALE_REF',
    'NOT_ACTIONABLE',
    'NOT_FOUND',
    'AMBIGUOUS',
    'UNSUPPORTED',
    'BUSY',
    'TIMEOUT',
    'DISCONNECTED',
    'CLOSED',
    'BAD_RESPONSE',
    'INVALID_REQUEST',
    'PROBE_ERROR',
    'SECURE',
    'SESSION_BUSY',
    'HOST_ERROR',
    'UNAVAILABLE',
    'STALE_TARGET',
    'STALE_CURSOR',
  ]),
  outcome: z.enum(['rejected', 'unknown']),
});
export function isWrite(q: Command) {
  return (
    (q.op === 'networkInspector' && inspectorWrite(q)) ||
    q.op === 'fill' ||
    q.op === 'press' ||
    (q.op === 'network' && q.mode === 'clear') ||
    (q.op === 'profile' && q.mode !== 'read')
  );
}
export { projectReact, projectNetwork, projectProfile } from './projection.js';

export * from './network-local.js';
export { networkClient } from './network-local-client.js';
