import { z } from 'zod';
import type { Command, Result } from './commands.js';
import { imageSchema, type Rect } from './screen-protocol.js';

export * from './screen-protocol.js';
export type { Address } from './commands.js';

export const captureMetadataSchema = z.strictObject({
  hostRunId: z.string().regex(/\S/).max(256), sessionId: z.string().regex(/\S/).max(256),
  generation: z.int().positive(), requestId: z.string().regex(/\S/).max(256), image: imageSchema,
  buildKey: z.string().regex(/^[a-f0-9]{64}$/).optional(), reactNative: z.string().max(64).regex(/^\d+\.\d+\.\d+$/),
});
export type CaptureMetadata = z.infer<typeof captureMetadataSchema>;
export type Saved = { path: string; metadataPath: string };
export type DiffOptions = {
  before: string; after: string; out: string; mask?: Rect[]; threshold?: number; maxDiffPixels?: number;
};
export type DiffResult = Saved & { match: boolean; differentPixels: number; comparedPixels: number };
export type PanelClient = { request(command: Command, signal?: AbortSignal): Promise<Result> };
export interface Visual {
  saveScreenshot(input: { png: Buffer; metadata: CaptureMetadata; out: string }): Promise<Saved>;
  diff(options: DiffOptions): Promise<DiffResult>;
  panel(client: PanelClient): Promise<void>;
}

export type VisualErrorCode = 'INVALID_PNG' | 'INVALID_METADATA' | 'INCOMPATIBLE_IMAGES' |
  'INVALID_OPTIONS' | 'OUTPUT_EXISTS' | 'ARTIFACT_IO' | 'TTY_REQUIRED';
export class VisualError extends Error {
  constructor(readonly code: VisualErrorCode, message: string) { super(message); }
}
