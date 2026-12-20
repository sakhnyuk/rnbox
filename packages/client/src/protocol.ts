import { owners as devOwners } from './devtools.js';
import { z } from 'zod';

export const connection = z.strictObject({
  serverToken: z.string().regex(/^[a-f0-9]{64}$/),
  port: z.int().min(1024).max(65535),
  token: z.string().regex(/^[a-f0-9]{64}$/),
});
export const capability = z.enum(['inspect', 'press', 'fill', 'owners']);
export const hello = z.strictObject({
  capabilities: z.array(capability),
  version: z.literal(1), runtime: z.uuid(), platform: z.enum(['android', 'ios']),
});
export const reference = z.strictObject({
  runtime: z.uuid(), element: z.uuid(), tag: z.int(), testID: z.string().min(1),
});
export const request = z.discriminatedUnion('op', [
  z.strictObject({ id: z.uuid(), op: z.literal('inspect') }),
  z.strictObject({ id: z.uuid(), op: z.enum(['owners', 'press']), ref: reference }),
  z.strictObject({ id: z.uuid(), op: z.literal('fill'), ref: reference, value: z.string().max(2048) }),
]);
export const response = z.discriminatedUnion('ok', [
  z.strictObject({ id: z.uuid(), ok: z.literal(true), result: z.unknown() }),
  z.strictObject({ id: z.uuid(), ok: z.literal(false), code: z.string().regex(/^[A-Z_]{1,64}$/) }),
]);
export const snapshot = z.strictObject({
  appState: z.string().nullable(),
  nodes: z.array(z.strictObject({
    tag: z.int(), element: z.uuid(), parent: z.int().optional(), type: z.string(),
    testID: z.string().optional(), text: z.string().optional(),
  })),
});
export const owners = devOwners.refine(r => r.owners.length === 1);
export type Reference = z.infer<typeof reference>;
export type Hello = z.infer<typeof hello>;
export type Snapshot = z.infer<typeof snapshot> & { runtime: string };
export type Connection = z.infer<typeof connection>;
