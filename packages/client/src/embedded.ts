import { z } from 'zod';
import {
  AppError,
  EMBEDDED_VERSION,
  action,
  capabilities,
  eventPage,
  installation,
  label,
  operation,
  pageOptions,
  platform,
  policy,
  profileResult,
} from './app.js';
import { evidence, owners as devOwners, networkOptions, profileOptions, results } from './devtools.js';
import {
  inspectorRequest, inspectorIntent, inspectorOwner, type InspectorIntent, type InspectorOwner, type InspectorResult,
} from './network-wire.js';
import { networkReadiness } from './network.js';

export const connection = z.strictObject({
  serverToken: z.string().regex(/^[a-f0-9]{64}$/),
  port: z.int().min(1024).max(65535),
  token: z.string().regex(/^[a-f0-9]{64}$/),
});
export const owners = devOwners.refine(r => r.owners.length === 1);
export type Connection = z.infer<typeof connection>;

export { EMBEDDED_VERSION };
const version = z.literal(EMBEDDED_VERSION);
const uuid = z.uuid();
const tag = z.int().positive().max(2147483647);
export const config = z.strictObject({ version, installation, connection });
export type Config = z.infer<typeof config>;
const target = { installationId: uuid, platform };
export const hello = z.strictObject({
  version, ...target, runtime: uuid, policy, capabilities, unavailable: capabilities,
  networkInspector: networkReadiness.optional(),
}).refine(h => {
  const caps = h.capabilities, ready = h.networkInspector;
  if (![...caps, ...h.unavailable].every(op => h.policy.capabilities.includes(op)) ||
      caps.some(op => h.unavailable.includes(op))) return false;
  if (!ready) return true;
  const profile = h.policy.networkInspector;
  if (!profile || !caps.includes('network') || ready.policy !== profile.name) return false;
  const { correlation, transport } = ready.extensions ?? {};
  for (const name of ['correlation','transport'] as const)
    if (!!ready.extensions?.[name] !== profile.routes.some(r => r.extensions?.includes(name))) return false;
  if (correlation?.ready && (!caps.includes('inspect') || (!caps.includes('press') && !caps.includes('fill')) ||
      (correlation.measures.includes('press') && (!caps.includes('press') || !caps.includes('react'))) ||
      (correlation.sources.includes('react') && !caps.includes('react')))) return false;
  return !transport?.ready || transport.sources[0] === (h.platform === 'android' ? 'okhttp' : 'urlSession');
});
export const peer = hello.safeExtend({ connectionId: uuid });
export type Hello = z.infer<typeof hello>;
export type Peer = z.infer<typeof peer>;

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
const timeout = z.int().min(1).max(120000);
export const command = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('inspect') }),
  z.strictObject({ op: z.enum(['press', 'owners']), ref: reference }),
  z.strictObject({ op: z.literal('fill'), ref: reference, value: z.string().max(2048) }),
  z.strictObject({ op: z.literal('react'), ref: reference.optional() }),
  z.strictObject({ op: z.literal('network'), ...networkOptions }),
  z.strictObject({ op: z.literal('profile'), ...profileOptions }),
  pageOptions.extend({ op: z.enum(['logs', 'errors']) }),
]);
export type Command = z.infer<typeof command>;
export const reply = {
  inspect: snapshot,
  press: action,
  fill: action,
  owners,
  react: results.react,
  network: results.network,
  profile: profileResult,
  logs: eventPage,
  errors: eventPage,
};
export type Reply = { [K in keyof typeof reply]: z.infer<(typeof reply)[K]> };
const ordinaryRequest = z.strictObject({ id: uuid, timeoutMs: timeout, command });
export const failure = z.strictObject({
  id: uuid,
  ok: z.literal(false),
  code: z.enum([
    'VERSION_MISMATCH',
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
export const response = z.discriminatedUnion('ok', [
  z.strictObject({ id: uuid, ok: z.literal(true), result: z.unknown() }),
  failure,
]);
export type Response = z.infer<typeof response>;
export const start = z.strictObject({ version, ...target });
const ipc = start.extend({ id: uuid, deadline: z.int().positive() });
export const stopped = z.strictObject({ stopped: z.literal(true) });
export const maxBytes = 1024 * 1024;
export interface Channel {
  status(timeoutMs: number, signal?: AbortSignal): Promise<Peer>;
  inspector?(expected: Peer, owner: InspectorOwner, intent: InspectorIntent, timeoutMs: number,
    signal?: AbortSignal): Promise<InspectorResult>;
  call<K extends Command['op']>(expected: Peer, command: Command & { op: K }, timeoutMs: number,
    owner?: InspectorOwner, beforeSend?: () => void, waitSignal?: AbortSignal): Promise<Reply[K]>;
  close(): Promise<void>;
}
export interface Handlers {
  ready(op: z.infer<typeof operation>): boolean;
  dispatch(command: Command, context: { id: string; timeoutMs: number; tag?: number }): Promise<unknown> | unknown;
  disconnect(): void;
}
export function isWrite(q: Command) {
  return (
    q.op === 'fill' ||
    q.op === 'press' ||
    (q.op === 'network' && q.mode === 'clear') ||
    (q.op === 'profile' && q.mode !== 'read')
  );
}
export { projectReact, projectNetwork, projectProfile } from './projection.js';

export * from './network-wire.js';
export { networkClient } from './network-client.js';
export function supportsInspector(peer: Hello) {
  return peer.capabilities.includes('network') && !!peer.networkInspector;
}

// Only the authenticated socket owner can issue a ticket. IPC callers supply no ticket.
export const actionTicket = z.strictObject({
  captureId: uuid, generation: z.int().positive(), actionId: uuid, nonce: uuid, remainingMs: timeout,
}).refine(t => new Set([t.captureId,t.actionId,t.nonce]).size === 3);
export type ActionTicket = z.infer<typeof actionTicket>;
export const ticketedPress = z.strictObject({ op: z.literal('press'), ref: reference, ticket: actionTicket });
export const ticketedAction = action.extend({ actionId: uuid });
export const request = z.union([ordinaryRequest, inspectorRequest,
  ordinaryRequest.extend({ command: ticketedPress }).refine(q => q.command.ticket.remainingMs <= q.timeoutMs &&
    q.id !== q.command.ticket.nonce && q.id !== q.command.ticket.actionId)]);
export type Request = z.infer<typeof request>;

export const ipcRequest = z.discriminatedUnion('op', [
  ipc.extend({ op: z.literal('status') }),
  ipc.extend({ op: z.literal('call'), connectionId: uuid, runtime: uuid, command, owner: inspectorOwner.optional() })
    .refine(q => !q.owner || q.command.op === 'press'),
  ipc.extend({ op: z.literal('inspector'), connectionId: uuid, runtime: uuid, owner: inspectorOwner, intent: inspectorIntent }),
  ipc.extend({ op: z.literal('stop'), processId: uuid }),
]);
export type IpcRequest = z.infer<typeof ipcRequest>;
export const listenerStatus = start.extend({
  processId: uuid, peer: peer.nullable(), peerError: z.literal('VERSION_MISMATCH').optional(),
}).refine(status => !status.peerError || !status.peer);
export function parseListenerStatus(value: unknown) {
  if (value && typeof value === 'object' && 'version' in value && value.version !== EMBEDDED_VERSION)
    throw new AppError('VERSION_MISMATCH');
  const parsed = listenerStatus.safeParse(value);
  if (!parsed.success) throw new AppError('BAD_RESPONSE');
  return parsed.data;
}
export { checkIntent, checkedResult } from './network-session.js';
