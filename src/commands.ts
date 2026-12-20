import { isolationSchema, type ResourceName, type ResourceMap, type UnmetResources } from './resource-protocol.js';
import type { HostMode } from './build/types.js';
import type { DiagnosticResult } from './diagnostics/history.js';
import { z } from 'zod';
import { networkOptions, profileOptions, reactOptions } from './devtools-protocol.js';
import { refSchema, type Action, type Failure, type Hello, type Response } from './protocol.js';

const id = z.string().regex(/\S/);
const timeoutMs = z.int().positive().max(2_147_000_000).optional();
export const address = z.strictObject({ hostRunId: id, sessionId: id, generation: z.int().positive() });

export type Address = z.infer<typeof address>;
const target = z.union([id, address]);
export type Target = z.infer<typeof target>;
const session = { target, timeoutMs };
const conditionFields = {
  testID: id.optional(), text: z.string().optional(), value: z.string().optional(),
  changedFrom: z.string().optional(), absent: z.literal(true).optional(),
  visibility: z.enum(['visible', 'hidden']).optional(), route: id.optional(),
};
function validCondition(c: z.infer<typeof conditionSchemaBase>) {
  if (c.absent) return !!c.testID && c.text === undefined && c.value === undefined &&
    c.visibility === undefined && c.changedFrom === undefined;
  if (c.changedFrom !== undefined && (!c.testID || c.value !== undefined || c.text !== undefined)) return false;
  if (c.value !== undefined && !c.testID) return false;
  return !!c.testID || c.text !== undefined || (!!c.route && !c.visibility);
}
const conditionSchemaBase = z.strictObject(conditionFields);
const conditionSchema = conditionSchemaBase.refine(validCondition);
export type Condition = z.infer<typeof conditionSchema>;

function actions<T extends z.ZodRawShape>(fields: T) {
  return [
    z.strictObject({ ...fields, op: z.literal('press'), testID: id }),
    z.strictObject({ ...fields, op: z.literal('press'), ref: refSchema }),
    z.strictObject({ ...fields, op: z.literal('fill'), testID: id, text: z.string() }),
    z.strictObject({ ...fields, op: z.literal('fill'), ref: refSchema, text: z.string() }),
    z.strictObject({ ...fields, op: z.literal('back') }),
  ] as const;
}
const input = z.union(actions({}));
export type Input = z.infer<typeof input>;

const page = { ...session, since: z.int().nonnegative().optional(), historyId: z.uuid().optional(),
  runtimeId: z.string().min(1).max(128).optional() };
export const diagnosticCommandSchema = z.union([
  z.strictObject({ op: z.literal('errors'), ...page }),
  z.strictObject({ op: z.literal('logs'), ...page, follow: z.literal(true).optional() }),
  z.strictObject({ op: z.literal(['health', 'diagnose']), ...session }),
  z.strictObject({ op: z.literal('wait'), ...session, healthy: z.literal(true) }),
]);
export type DiagnosticCommand = z.infer<typeof diagnosticCommandSchema>;
export function isDiagnostic(command: Command): command is DiagnosticCommand {
  return command.op === 'errors' || command.op === 'logs' || command.op === 'health' ||
    command.op === 'diagnose' || (command.op === 'wait' && 'healthy' in command);
}

const requireIsolated = isolationSchema.optional();
export const commandSchema = z.union([
  diagnosticCommandSchema,
  z.strictObject({ op: z.literal('list') }), z.strictObject({ op: z.literal('stop') }),
  z.strictObject({ op: z.literal('create'), name: id, project: id, timeoutMs, requireIsolated }),
  z.strictObject({ op: z.literal('reset'), ...session, requireIsolated }),
  z.strictObject({ op: z.literal('destroy'), ...session }),
  z.strictObject({ op: z.literal('hide'), ...session }),
  z.strictObject({ op: z.literal('show'), ...session, switch: z.literal(true).optional(), pin: z.literal(true).optional() }),
  z.strictObject({ op: z.literal('unpin'), ...session }),
  z.strictObject({ op: z.literal('withDevice'), ...session }),
  z.strictObject({ op: z.literal('screenshot'), ...session, testID: id.optional(), ref: refSchema.optional() })
    .refine(c => !(c.testID && c.ref)),
  z.strictObject({ op: z.literal('inspect'), ...session, react: z.literal(true).optional() }),
  z.strictObject({ op: z.literal('react'), ...session, ...reactOptions, testID: id.optional(), ref: refSchema.optional() })
    .refine(c => !(c.testID && c.ref)),
  z.strictObject({ op: z.literal('profile'), ...session, ...profileOptions }),
  z.strictObject({ op: z.literal('network'), ...session, ...networkOptions }),
  ...actions(session),
  z.strictObject({ op: z.literal('wait'), ...session, ...conditionFields }).refine(validCondition),
  z.strictObject({ op: z.literal('trace'), ...session, action: input, until: conditionSchema.optional() }),
]);
export type Command = z.infer<typeof commandSchema>;
export type SessionCommand = Exclude<Command, DiagnosticCommand | { op: 'list' | 'stop' }>;

export function timeout(command: SessionCommand | DiagnosticCommand) {
  return command.timeoutMs ?? (command.op === 'create' || command.op === 'reset' ? 60_000 : 10_000);
}

export type SessionInfo = z.infer<typeof address> & {
  requireIsolated?: ResourceName[];
  name: string; shown: boolean; revision: number; project: string; metroPid: number;
  bundleUrl: string; metroAlive: boolean; route?: { name: string; revision: number };
};
export type WindowOp = 'show' | 'hide' | 'unpin' | 'withDevice' | 'screenshot';
export type WindowStatus = {
  owner: Address | null; pinned: boolean; active: WindowOp | null; queued: number; uncertain: boolean;
};
export type Status = {
  ok: true; op: 'list'; pid: number; host: (Hello & { resources?: ResourceMap }) | null; sessions: SessionInfo[];
  window: WindowStatus; mode: 'manual' | 'managed'; hostMode?: HostMode;
};
export type Started = { ok: true; op: 'start'; pid: number; connectUrl: string };
type Recording = Extract<Response, { op: 'trace' }>;
export type SessionResult = (Address & {ok: true; op: 'unpin' | 'withDevice'}) | Exclude<Response, Recording | Failure> |
  (Recording & { actionId: string; action: Action; conditionObserved: 'yes' | 'unknown'; revision?: number }) |
  (Failure & { error: { resources?: UnmetResources }; action?: Action; trace?: Recording['trace'] });
// A legacy daemon cannot assign an address for a locally rejected command.
type IsolationRefusal = {
  ok: false; op: 'create' | 'reset';
  error: Failure['error'] & { code: 'UNSUPPORTED'; outcome: 'rejected'; resources: UnmetResources };
};
export type Result = DiagnosticResult | SessionResult | IsolationRefusal | Status | { ok: true; op: 'stop' } | { ok: false; reason: string };
