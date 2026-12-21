import { createHash } from 'node:crypto';
import { z } from 'zod';
import { rectSchema, VisualError, type DiffOptions, type DiffResult, type Rect } from '../visual-api.js';
import { filePath, readScreenshot, writePair } from './artifacts.js';
import { encodePng } from './png.js';

const optionsSchema = z.strictObject({
  before: z.string(), after: z.string(), out: z.string(),
  mask: z.array(rectSchema).max(128).default([]),
  threshold: z.int().min(0).max(255).default(0), maxDiffPixels: z.int().nonnegative().default(0),
});

type Shot = Awaited<ReturnType<typeof readScreenshot>>;

function checkCompatible(before: Shot, after: Shot) {
  const a = before.report.metadata.image, b = after.report.metadata.image;
  if (a.platform !== b.platform || a.source !== b.source || a.appearance !== b.appearance ||
      a.scale !== b.scale || a.rootWidth !== b.rootWidth || a.rootHeight !== b.rootHeight ||
      a.rect.x !== b.rect.x || a.rect.y !== b.rect.y || before.width !== after.width || before.height !== after.height ||
      (a.elementId === undefined) !== (b.elementId === undefined) || before.profile !== after.profile) {
    throw new VisualError('INCOMPATIBLE_IMAGES', 'The environment, color profile, target type or capture area differs');
  }
}

function compare(before: Shot, after: Shot, mask: Rect[], threshold: number) {
  const { width, height, rgba: a } = before;
  const b = after.rgba;
  if (mask.some(r => r.x + r.width > width || r.y + r.height > height)) {
    throw new VisualError('INVALID_OPTIONS', 'Mask extends beyond the screenshot');
  }
  // Count the union of rectangles without allocating a bitmap per mask.
  const edges = new Int16Array(width + 1);
  let comparedPixels = 0, differentPixels = 0;
  for (let y = 0; y < height; y++) {
    edges.fill(0);
    for (const r of mask) {
      if (y < r.y || y >= r.y + r.height) continue;
      edges[r.x]!++;
      edges[r.x + r.width]!--;
    }
    let depth = 0;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      depth += edges[x]!;
      // The decoded baseline is private to this comparison. Reuse it for the report.
      if (depth) {
        a.writeUInt32BE(0x4076d6ff, i);
        continue;
      }
      comparedPixels++;
      const delta = Math.max(Math.abs(a[i]! - b[i]!), Math.abs(a[i + 1]! - b[i + 1]!),
        Math.abs(a[i + 2]! - b[i + 2]!), Math.abs(a[i + 3]! - b[i + 3]!));
      if (delta > threshold) {
        a.writeUInt32BE(0xef254aff, i);
        differentPixels++;
      } else {
        // A muted 16-level backdrop keeps even noisy inputs within the PNG budget.
        const grey = 112 + ((a[i]! + 2 * a[i + 1]! + a[i + 2]!) >> 6) * 9;
        a[i] = a[i + 1] = a[i + 2] = grey;
        a[i + 3] = 255;
      }
    }
  }
  if (!comparedPixels) throw new VisualError('INVALID_OPTIONS', 'Masks cover the entire screenshot');
  return { comparedPixels, differentPixels };
}

// Each comparison retains two decoded images across asynchronous reads.
// Bound the process-wide working set even for callers using Promise.all.
let comparing = 0;
export async function diff(options: DiffOptions): Promise<DiffResult> {
  if (comparing >= 2) throw new VisualError('ARTIFACT_IO', 'Wait for one of the two comparisons to finish');
  comparing++;
  try {
    return await compareFiles(options);
  } finally {
    comparing--;
  }
}

async function compareFiles(options: DiffOptions) {
  const parsed = optionsSchema.safeParse(options);
  if (!parsed.success) throw new VisualError('INVALID_OPTIONS', 'Check paths, masks and comparison thresholds');
  const { mask, threshold, maxDiffPixels } = parsed.data;
  const out = filePath(parsed.data.out);
  const before = await readScreenshot(filePath(parsed.data.before));
  const after = await readScreenshot(filePath(parsed.data.after));
  checkCompatible(before, after);
  const { comparedPixels, differentPixels } = compare(before, after, mask, threshold);
  const result = { match: differentPixels <= maxDiffPixels, differentPixels, comparedPixels };
  const png = encodePng(before);
  const files = await writePair(out, png, {
    format: 'rnbox.diff.v1', before: before.report, after: after.report,
    mask, threshold, maxDiffPixels, ...result, maskedPixels: before.width * before.height - comparedPixels,
    sha256: createHash('sha256').update(png).digest('hex'),
  });
  return { ...files, ...result };
}
