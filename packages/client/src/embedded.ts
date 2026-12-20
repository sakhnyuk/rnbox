import { z } from 'zod';
import {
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
import { evidence, networkOptions, profileOptions, results } from './devtools.js';
import {
  inspectorRequest, inspectorIntent, inspectorOwner, type InspectorIntent, type InspectorOwner, type InspectorResult,
} from './network-wire.js';
import { networkPolicy, networkReadiness } from './network.js';
import { connection, owners } from './protocol.js';

const uuid = z.uuid();
const tag = z.int().positive().max(2147483647);
export const config = z.strictObject({ version: z.literal(2), installation, connection });
export type Config = z.infer<typeof config>;
const target = { installationId: uuid, platform };
export const hello = z
  .strictObject({
    version: z.literal(2),
    ...target,
    runtime: uuid,
    policy,
    capabilities,
    unavailable: capabilities,
  })
  .refine(
    (h) =>
      [...h.capabilities, ...h.unavailable].every((op) => h.policy.capabilities.includes(op)) &&
      !h.capabilities.some((op) => h.unavailable.includes(op)),
  );
export type HelloV2 = z.infer<typeof hello>;
export const peer = hello.safeExtend({ connectionId: uuid });
export type Peer = z.infer<typeof peer> | PeerV3;
export const reference = z.strictObject({
  runtime: uuid,
  root: uuid,
  element: uuid,
  testID: label,
  tag: tag.optional(),
});
export type ReferenceV2 = z.infer<typeof reference>;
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
export const request = z.strictObject({ id: uuid, timeoutMs: timeout, command });
export const failure = z.strictObject({
  id: uuid,
  ok: z.literal(false),
  code: z.enum([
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
export const start = z.strictObject({ version: z.literal(1), ...target });
const ipc = start.extend({ id: uuid, deadline: z.int().positive() });
export const ipcRequest = z.discriminatedUnion('op', [
  ipc.extend({ op: z.literal('status') }),
  ipc.extend({ op: z.literal('call'), connectionId: uuid, runtime: uuid, command }),
  ipc.extend({ op: z.literal('inspector'), connectionId: uuid, runtime: uuid, owner: inspectorOwner, intent: inspectorIntent }),
  ipc.extend({ op: z.literal('stop'), processId: uuid }),
]);
export type IpcRequest = z.infer<typeof ipcRequest>;

export const stopped = z.strictObject({ stopped: z.literal(true) });
export const maxBytes = 1024 * 1024;
export interface Channel {
  status(timeoutMs: number, signal?: AbortSignal): Promise<Peer>;
  inspector?(expected: Peer, owner: InspectorOwner, intent: InspectorIntent, timeoutMs: number,
    signal?: AbortSignal): Promise<InspectorResult>;
  call<K extends Command['op']>(expected: Peer, command: Command & { op: K }, timeoutMs: number): Promise<Reply[K]>;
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

// v3 is an explicit installation choice. The v2 schemas above remain closed.
export * from './network-wire.js';
export { networkClient } from './network-client.js';
export const policyV3 = policy.extend({ networkInspector: networkPolicy })
  .refine(p => p.capabilities.includes('network'));
export const installationV3 = installation.extend({ policy: policyV3 });
export const configV3 = config.extend({ version: z.literal(3), installation: installationV3 });
export type ConfigV3 = z.infer<typeof configV3>;
export type InstallationV3 = z.infer<typeof installationV3>;
export const helloV3 = z.strictObject({
  version: z.literal(3), ...target, runtime: uuid, policy: policyV3,
  capabilities, unavailable: capabilities, networkInspector: networkReadiness.optional(),
}).refine(h =>
  [...h.capabilities, ...h.unavailable].every(op => h.policy.capabilities.includes(op)) &&
  !h.capabilities.some(op => h.unavailable.includes(op)) &&
  (!h.networkInspector || (h.capabilities.includes('network') &&
    h.networkInspector.policy === h.policy.networkInspector.name)));
export type HelloV3 = z.infer<typeof helloV3>;
export const peerV3 = helloV3.safeExtend({ connectionId: uuid });
export type PeerV3 = z.infer<typeof peerV3>;
export const requestV3 = z.union([request, inspectorRequest]);
export type RequestV3 = z.infer<typeof requestV3>;
export function supportsInspector(peer: HelloV2 | HelloV3) {
  return peer.version === 3 && peer.capabilities.includes('network') && !!peer.networkInspector;
}

export const listenerStatus = start.extend({
  processId: uuid, bridgeVersion: z.literal(3).optional(), peer: z.union([peer, peerV3]).nullable(),
});
export type ListenerStatus = z.infer<typeof listenerStatus>;
