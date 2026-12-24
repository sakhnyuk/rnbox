import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { AppError, capabilities, operation, platform, SESSION_VERSION } from './app.js';
import { command, reference, failure, isWrite, projectProfile, reply, networkSources, networkReadiness,
  validNetworkSupport, checkIntent, checkedNetworkLog, checkedResult, networkLimits, type Command } from './embedded.js';

import { projectLocal, maskText, credentialInput } from './session-probe.js';

export { SESSION_VERSION };
export * from './session-probe.js';
export const version = SESSION_VERSION;
export const release: string = createRequire(import.meta.url)('../package.json').version;
export const maxBytes = 1024 * 1024;
export const maxTargets = 32;
export const checkout = (root: string) => createHash('sha256').update(realpathSync(root)).digest('hex');
const projectId = z.string().regex(/^[a-f0-9]{64}$/);
const uuid = z.uuid();
const protocol = z.literal(version);
const appId = z.string().max(255).regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/);
const build = z.string().min(1).max(128);
export const hello = z.strictObject({
  type: z.literal('hello'), version: protocol, projectId, platform, appId, instanceId: uuid, runtime: uuid,
  packageVersion: build, probeVersion: build,
});
export type Hello = z.infer<typeof hello>;
export const binding = z.strictObject({ projectId, targetId: uuid, runtime: uuid, connectionId: uuid });
export type Binding = z.infer<typeof binding>;
const bound = { version: protocol, binding };
export const connected = z.strictObject({ ...bound, type: z.literal('connected') });
export const ready = z.strictObject({
  ...bound, type: z.literal('ready'), capabilities, unavailable: capabilities, missing: capabilities,
  bundleRevision: uuid.optional(), networkSources: networkSources.optional(), networkInspector: networkReadiness.optional(),
}).refine(r => {
  const all = [...r.capabilities, ...r.unavailable, ...r.missing];
  return all.length === operation.options.length && new Set(all).size === all.length && validNetworkSupport(r);
});
export type Ready = z.infer<typeof ready>;
export const target = ready.safeExtend({ platform, appId }).refine(validNetworkSupport);
export type Target = z.infer<typeof target>;
const response = { ...bound, type: z.literal('response'), id: uuid };
export const appMessage = z.union([
  hello, ready, z.strictObject({ ...bound, type: z.enum(['poll', 'disconnect']) }),
  z.strictObject({ ...response, ok: z.literal(true), result: z.unknown() }),
  failure.extend(response),
]);
export type AppMessage = z.infer<typeof appMessage>;
const timeoutMs = z.int().min(1).max(120000);
export const ticket = z.strictObject({ traceId: uuid, actionId: uuid, nonce: uuid, remainingMs: timeoutMs })
  .refine(t => new Set([t.traceId, t.actionId, t.nonce]).size === 3);
export const request = z.strictObject({ ...bound, type: z.literal('request'), id: uuid, timeoutMs,
  command: z.union([command, z.strictObject({ op: z.literal('press'), ref: reference, ticket })]),
}).refine(r => !('ticket' in r.command) || r.command.ticket.remainingMs <= r.timeoutMs);
export const cancel = z.strictObject({ ...bound, type: z.literal('cancel'), id: uuid });
export const hostMessage = z.discriminatedUnion('type', [connected, request, cancel]);
export type HostMessage = z.infer<typeof hostMessage>;

const address = { projectId, version: protocol, id: uuid, deadline: z.int().positive() };
export const localRequest = z.discriminatedUnion('op', [
  z.strictObject({ ...address, op: z.literal('list') }),
  z.strictObject({ ...address, op: z.literal('status'), binding }),
  z.strictObject({ ...address, op: z.literal('call'), binding, command }),
]);
export type LocalRequest = z.infer<typeof localRequest>;
export const localReply = z.discriminatedUnion('ok', [
  z.strictObject({ id: uuid, ok: z.literal(true), result: z.unknown() }),
  z.strictObject({ id: uuid, ok: z.literal(false), code: z.string().regex(/^[A-Z_]{1,48}$/),
    outcome: z.enum(['rejected','unknown']) }),
]);

export function checkCommand(peer: Target, q: Command) {
  if (q.op === 'networkInspector') return checkIntent(peer, q);
  if (!peer.capabilities.includes(q.op))
    throw new AppError(peer.unavailable.includes(q.op) ? 'UNAVAILABLE' : 'UNSUPPORTED');
  if ('ref' in q && q.ref && q.ref.runtime !== peer.binding.runtime) throw new AppError('STALE_REF');
}

export function replyLimit(q: LocalRequest) {
  return q.op === 'call' && q.command.op === 'networkInspector' ? networkLimits.responseBytes : maxBytes;
}

export function checkResult(peer: Target, q: Command, input: unknown, id: string) {
  const bad = () => new AppError('BAD_RESPONSE', isWrite(q) ? 'unknown' : 'rejected');
  if (q.op === 'networkInspector') return checkedResult(peer, q, input, id);
  if (q.op === 'network') return checkedNetworkLog(peer, input);
  if (q.op === 'inspect') {
    const snapshot = reply.inspect.parse(input);
    for (const n of snapshot.nodes) {
      if (n.testID && credentialInput(n.type, n.testID)) {
        n.secure = true;
        delete n.text;
        delete n.value;
      }
      if (n.text) n.text = maskText(n.text);
      if (n.value) n.value = maskText(n.value);
    }
    return snapshot;
  }
  if (q.op === 'react') return projectLocal(reply.react.parse(input));
  if (q.op === 'profile') return projectProfile(reply.profile.parse(input));
  if (q.op === 'owners') {
    const data = reply.owners.parse(input);
    if (!q.ref.tag || data.owners[0]?.tag !== q.ref.tag) throw bad();
    return data;
  }
  if (q.op === 'logs' || q.op === 'errors') {
    const data = reply[q.op].parse(input);
    for (const row of data.events) if (row.message) row.message = maskText(row.message);
    if ((q.historyId && q.historyId !== data.historyId) || data.nextCursor < (q.since ?? 0) ||
      data.events.some(row => row.seq <= (q.since ?? 0))) throw bad();
    return data;
  }
  return reply[q.op].parse(input);
}
