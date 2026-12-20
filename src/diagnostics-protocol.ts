import { z } from 'zod';

export const MAX_SIGNAL_BYTES = 4096;
export const MAX_DIAGNOSTIC_BYTES = 8192;
const positive = z.int().positive().max(2147483647);
const dropped = positive.optional();
const revisionId = z.string().regex(/^[a-f0-9]{1,64}$/);
const bundleId = z.string().regex(/^[a-f0-9]{16,64}$/);
const generated = z.strictObject({ line: positive, column: z.int().min(0).max(2147483647) });
export const sourceFrameSchema = z.strictObject({
  file: z.string().min(1).max(256)
    .regex(/^[\p{L}\p{N}_.@+()\[\] /-]+$/u)
    .refine(s => s.split('/').every(p => p.trim() && p !== '.' && p !== '..') &&
      !/(?:token|password|secret|authorization|bearer|[a-f0-9]{32})/i.test(s)),
  line: positive, column: positive.optional(),
});
export const sourceFramesSchema = z.array(sourceFrameSchema).max(8);
export type SourceFrame = z.infer<typeof sourceFrameSchema>;
const coordinates = { bundleId: bundleId.optional(), frames: z.array(generated).min(1).max(8).optional() };
const js = z.discriminatedUnion('code', [
  z.strictObject({ source: z.literal('js'), code: z.literal(['JS_EXCEPTION', 'JS_REJECTION']),
    stage: z.literal('runtime'), fatal: z.boolean().optional(), ...coordinates, dropped }),
  z.strictObject({ source: z.literal('react'), code: z.literal(['REACT_ERROR', 'REACT_WARNING']),
    stage: z.literal('render'), fatal: z.boolean().optional(), ...coordinates, dropped }),
  z.strictObject({ source: z.literal('console'), code: z.literal('CONSOLE_LOG'),
    stage: z.literal('runtime'), ...coordinates, dropped, logDropped: positive.optional() }),
  z.strictObject({ source: z.literal('console'), code: z.literal(['CONSOLE_WARNING', 'CONSOLE_ERROR']),
    stage: z.literal('runtime'), ...coordinates, dropped }),
  z.strictObject({ source: z.literal('hmr'), code: z.literal('HMR_ERROR'), stage: z.literal('hmr'), ...coordinates, dropped }),
  z.strictObject({ source: z.literal('hmr'), code: z.literal('HMR_APPLIED'), stage: z.literal('hmr'), revisionId, dropped }),
  z.strictObject({ source: z.literal('react'), code: z.literal('REACT_COMMIT'), stage: z.literal('render'),
    commitSeq: positive, revisionId: revisionId.optional(), dropped }),
  z.strictObject({ source: z.literal('js'), code: z.literal('JS_COVERAGE_INCOMPLETE'), stage: z.literal('runtime'), dropped }),
]).refine(s => !('frames' in s && s.frames) || !!s.bundleId);
const native = z.discriminatedUnion('code', [
  z.strictObject({ source: z.literal('native'), stage: z.literal('load'),
    code: z.literal(['NATIVE_LOAD_FAILED', 'NATIVE_READY']), dropped }),
  z.strictObject({ source: z.literal('native'), stage: z.literal('runtime'),
    code: z.literal(['NATIVE_RUNTIME_ERROR', 'NATIVE_FATAL', 'NATIVE_COVERAGE_INCOMPLETE']), dropped }),
]);
const metro = z.discriminatedUnion('code', [
  z.strictObject({ source: z.literal('metro'), stage: z.literal('bundle'),
    code: z.literal(['METRO_CONFIG', 'METRO_START', 'METRO_EXIT', 'METRO_BUILD', 'METRO_BUILD_OK']),
    frames: sourceFramesSchema.optional(), dropped }),
  z.strictObject({ source: z.literal('babel'), stage: z.literal('transform'), code: z.literal('BABEL_TRANSFORM'),
    frames: sourceFramesSchema.optional(), dropped }),
  z.strictObject({ source: z.literal('metro'), stage: z.literal('resolve'), code: z.literal('MODULE_RESOLUTION'),
    frames: sourceFramesSchema.optional(), dropped }),
  z.strictObject({ source: z.literal('hmr'), stage: z.literal('hmr'), code: z.literal('HMR_ERROR'),
    frames: sourceFramesSchema.optional(), dropped }),
]);
const fits = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) <= MAX_SIGNAL_BYTES;
export const jsSignalSchema = js.refine(fits);
export const nativeSignalSchema = native.refine(fits);
export const metroSignalSchema = metro.refine(fits);
export const diagnosticSignalSchema = z.union([jsSignalSchema, nativeSignalSchema, metroSignalSchema]);
export const metroMessageSchema = z.strictObject({ diagnostic: metroSignalSchema });
const id = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
const run = { version: z.literal(1), hostRunId: id };
export const diagnosticFrameSchema = z.union([
  z.strictObject({ ...run, diagnostic: nativeSignalSchema.refine(s => s.code !== 'NATIVE_READY') }),
  z.strictObject({ ...run, sessionId: id, requestId: id, generation: positive,
    diagnostic: z.union([jsSignalSchema, nativeSignalSchema]) }),
]).refine(value => Buffer.byteLength(JSON.stringify(value)) <= MAX_DIAGNOSTIC_BYTES);

export type DiagnosticFrame = z.infer<typeof diagnosticFrameSchema>;
export type DiagnosticSignal = z.infer<typeof diagnosticSignalSchema>;
export type JSSignal = z.infer<typeof jsSignalSchema>;
export type MetroSignal = z.infer<typeof metroSignalSchema>;
export type MetroReporter = (input: { workerId: string; event: MetroSignal }) => void;
export interface MetroDiagnosticsLease {
  readonly workerId: string;
  symbolicate?(event: JSSignal): Promise<SourceFrame[]>;
}
