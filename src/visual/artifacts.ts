import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, unlink, type FileHandle } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { captureMetadataSchema, MAX_PNG_BYTES, VisualError, type CaptureMetadata, type Saved } from '../visual-api.js';
import { decodePng } from './png.js';

const maxJsonBytes = 64 * 1024;
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const sidecar = z.strictObject({
  format: z.literal('rnbox.screenshot.v1'), metadata: captureMetadataSchema,
  bytes: z.int().positive().max(MAX_PNG_BYTES), sha256: hash, captureSha256: hash,
});
const sha256 = (input: Buffer | string) => createHash('sha256').update(input).digest('hex');
const invalid = () => new VisualError('INVALID_METADATA', 'Metadata is missing, corrupt or inconsistent with the PNG');
const ioError = () => new VisualError('ARTIFACT_IO', 'Could not read or write screenshot files');

export function filePath(input: string) {
  if (typeof input !== 'string' || !input.trim() || input.includes('\0')) {
    throw new VisualError('INVALID_OPTIONS', 'Specify a file path');
  }
  return resolve(input);
}

async function removeOwned(file: FileHandle, path: string) {
  const original = await file.stat();
  const current = await lstat(path);
  if (original.ino === current.ino && original.dev === current.dev) await unlink(path);
}

export async function writePair(out: string, png: Buffer, report: object): Promise<Saved> {
  const path = filePath(out), metadataPath = path + '.json';
  const json = JSON.stringify(report, null, 2) + '\n';
  if (Buffer.byteLength(json) > maxJsonBytes) throw invalid();
  const created = new Map<string, FileHandle>();
  try {
    // Keep both descriptors until the pair is complete. A colliding name
    // (including a dangling symlink) must never be truncated or removed.
    for (const name of [path, metadataPath]) created.set(name, await open(name, 'wx', 0o600));
    await created.get(path)!.writeFile(png);
    await created.get(metadataPath)!.writeFile(json);
    return { path, metadataPath };
  } catch (error) {
    await Promise.allSettled([...created].map(([name, handle]) => removeOwned(handle, name)));
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new VisualError('OUTPUT_EXISTS', 'A PNG or JSON file already exists. Choose a new path');
    }
    throw ioError();
  } finally {
    await Promise.allSettled([...created.values()].map(handle => handle.close()));
  }
}

async function readLimited(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) {
      if (limit === maxJsonBytes) throw invalid();
      throw new VisualError('INVALID_PNG', 'Expected a regular PNG file within the size limit');
    }
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await file.read(bytes, used, bytes.length - used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used !== stat.size) throw ioError();
    return bytes.subarray(0, used);
  } finally {
    await file.close();
  }
}

function verify(png: Buffer, metadata: CaptureMetadata) {
  const image = decodePng(png);
  const { width, height } = metadata.image.rect;
  if (width !== image.width || height !== image.height) throw invalid();
  return image;
}

export async function saveScreenshot(input: { png: Buffer; metadata: CaptureMetadata; out: string }) {
  const parsed = captureMetadataSchema.safeParse(input.metadata);
  if (!parsed.success) throw invalid();
  if (!Buffer.isBuffer(input.png) || input.png.length > MAX_PNG_BYTES) {
    throw new VisualError('INVALID_PNG', 'Expected a PNG within the size limit');
  }
  // Retain the exact validated bytes across asynchronous file operations.
  const png = Buffer.from(input.png);
  const metadata = parsed.data;
  verify(png, metadata);
  const capture = { format: 'rnbox.screenshot.v1', metadata, bytes: png.length, sha256: sha256(png) };
  return writePair(input.out, png, { ...capture, captureSha256: sha256(JSON.stringify(capture)) });
}

export async function readScreenshot(path: string) {
  let report;
  try {
    const json = await readLimited(path + '.json', maxJsonBytes);
    report = sidecar.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(json)));
  } catch {
    throw invalid();
  }
  const { captureSha256, ...capture } = report;
  if (sha256(JSON.stringify(capture)) !== captureSha256) throw invalid();
  const png = await readLimited(path, MAX_PNG_BYTES).catch(error => {
    throw error instanceof VisualError ? error : ioError();
  });
  if (png.length !== report.bytes || sha256(png) !== report.sha256) throw invalid();
  return { report, ...verify(png, report.metadata) };
}
