import { z } from 'zod';

export const MAX_PNG_BYTES = 8 * 1024 * 1024;
export const MAX_PIXELS = 8_388_608;
export const MAX_SIDE = 8192;
export const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const side = z.int().positive().max(MAX_SIDE);
export const rectSchema = z.strictObject({
  x: z.int().nonnegative(), y: z.int().nonnegative(), width: side, height: side,
});
export type Rect = z.infer<typeof rectSchema>;
export const imageSchema = z.strictObject({
  revision: z.int().positive(), elementId: z.string().regex(/\S/).max(256).optional(),
  platform: z.enum(['android', 'ios']), source: z.enum(['pixelCopy', 'drawHierarchy']),
  osVersion: z.string().regex(/^[0-9A-Za-z._ -]{1,64}$/), scale: z.number().positive().max(32),
  appearance: z.enum(['light', 'dark', 'unknown']),
  rootWidth: side, rootHeight: side, rect: rectSchema,
}).refine(({ platform, source, rootWidth, rootHeight, rect, elementId }) =>
  (platform === 'android') === (source === 'pixelCopy') &&
  rootWidth * rootHeight <= MAX_PIXELS &&
  rect.x + rect.width <= rootWidth && rect.y + rect.height <= rootHeight &&
  (elementId !== undefined || (rect.width === rootWidth && rect.height === rootHeight)));
export type ImageInfo = z.infer<typeof imageSchema>;

export const pngSchema = z.string().min(4).max(4 * Math.ceil(MAX_PNG_BYTES / 3)).refine(value => {
  if (value.length % 4 || Buffer.byteLength(value, 'base64') > MAX_PNG_BYTES) return false;
  return Buffer.from(value, 'base64').toString('base64') === value;
});
