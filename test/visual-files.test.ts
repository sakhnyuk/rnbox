import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { responseSchema } from '../src/protocol.js';
import { MAX_PNG_BYTES, type CaptureMetadata, type ImageInfo } from '../src/visual-api.js';
import { readScreenshot, saveScreenshot } from '../src/visual/artifacts.js';
import { diff } from '../src/visual/diff.js';
import { decodePng, encodePng } from '../src/visual/png.js';

async function folder(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'rnbox-visual-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const metadata: CaptureMetadata = {
  requestId: 'r', hostRunId: 'h', sessionId: 's', generation: 2, reactNative: '0.88.2',
  image: { platform: 'android', source: 'pixelCopy', scale: 2, revision: 1,
    appearance: 'light', osVersion: '16', rootWidth: 2, rootHeight: 2, rect: { x: 0, y: 0, width: 2, height: 2 } },
};
const blank = Buffer.alloc(16);
function shot(out: string, rgba = blank, image: Partial<ImageInfo> = {}) {
  return saveScreenshot({
    out, png: encodePng({ width: 2, height: 2, rgba }),
    metadata: { ...metadata, image: { ...metadata.image, ...image } },
  });
}

for (const platform of ['android', 'ios']) {
  test(platform + ' screen examples save exact frame and component bytes and private sidecars', async t => {
    const dir = await folder(t);
    const lines = await readFile(new URL('../../examples/screen-' + platform + '.jsonl', import.meta.url), 'utf8');
    let checked = 0;
    for (const line of lines.trim().split('\n')) {
      const reply = responseSchema.safeParse(JSON.parse(line)).data;
      if (!reply?.ok || reply.op !== 'screenshot') continue;
      const { image, requestId, generation, hostRunId, sessionId } = reply;
      const meta = { image, requestId, generation, hostRunId, sessionId, reactNative: '0.88.2' };
      const png = Buffer.from(reply.png, 'base64');
      const out = join(dir, requestId + '.png');
      const saving = saveScreenshot({ png, metadata: meta, out });
      png.fill(0);
      const saved = await saving;
      assert.deepEqual(saved, { path: out, metadataPath: out + '.json' });
      for (const path of Object.values(saved)) assert.equal((await stat(path)).mode & 0o777, 0o600);
      assert.equal((await readFile(out)).toString('base64'), reply.png);
      assert.deepEqual((await readScreenshot(out)).report.metadata, meta);
      assert.ok(!(await readFile(saved.metadataPath, 'utf8')).includes(reply.png));
      checked++;
    }
    assert.equal(checked, 2);
  });
}

test('rejects malformed pixels and unexpected metadata before creating either file', async t => {
  const dir = await folder(t);
  const out = join(dir, 'shot.png');
  const png = encodePng({ width: 2, height: 2, rgba: blank });
  await assert.rejects(saveScreenshot({ out, png: Buffer.of(0), metadata }), { code: 'INVALID_PNG' });
  await assert.rejects(shot(out, blank, { elementId: 'e', rect: { x: 1, y: 1, width: 1, height: 1 } }),
    { code: 'INVALID_METADATA' });
  const unsafe = { ...metadata, path: join(dir, 'attacker'), token: 'do-not-log' };
  await assert.rejects(saveScreenshot({ out, png, metadata: unsafe }), e =>
    e instanceof Error && !e.message.includes(unsafe.token));
  await assert.rejects(shot(join(dir, 'missing', 'test')), { code: 'ARTIFACT_IO' });
  assert.deepEqual(await readdir(dir), []);
});

test('a competing writer or pre-existing file or symlink never loses its artifacts', async t => {
  const dir = await folder(t);
  const out = join(dir, 'shot.png');
  await symlink(join(dir, 'missing'), out + '.json');
  await assert.rejects(shot(out), { code: 'OUTPUT_EXISTS' });
  assert.deepEqual(await readdir(dir), ['shot.png.json']);
  await rm(out + '.json');
  await writeFile(out + '.json', 'mine');
  await assert.rejects(shot(out), { code: 'OUTPUT_EXISTS' });
  assert.equal(await readFile(out + '.json', 'utf8'), 'mine');
  await rm(out + '.json');
  const attempts = await Promise.allSettled([shot(out), shot(out, Buffer.alloc(16, 99))]);
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
  const first = await readScreenshot(out);
  await assert.rejects(shot(out), { code: 'OUTPUT_EXISTS' });
  assert.deepEqual(await readScreenshot(out), first);
});

test('RGBA threshold and changed pixel budget are inclusive and masks form a union', async t => {
  const dir = await folder(t);
  const before = join(dir, 'a'), after = join(dir, 'b'), out = join(dir, 'diff');
  await shot(before);
  await shot(after, Buffer.from([15, 0, 0, 0, 0, 0, 0, 20, 0, 0, 0, 21, 0, 22, 0, 0]), { revision: 4 });
  const strict = await diff({ before, after, out });
  assert.deepEqual(strict, { path: out, metadataPath: out + '.json', match: false, differentPixels: 4, comparedPixels: 4 });
  const mask = [{ x: 0, y: 0, width: 1, height: 2 }, { x: 0, y: 1, width: 1, height: 1 }];
  const result = await diff({ before, after, out: out + '2', mask, threshold: 20, maxDiffPixels: 1 });
  assert.equal(result.match, true);
  assert.equal(result.comparedPixels, 2);
  assert.equal(result.differentPixels, 1);
  const report = JSON.parse(await readFile(result.metadataPath, 'utf8'));
  assert.deepEqual(report.mask, mask);
  assert.equal(report.threshold, 20);
  assert.equal(report.maxDiffPixels, 1);
  assert.equal(report.before.metadata.image.revision, 1);
  assert.equal(report.after.metadata.image.revision, 4);
  const pixels = decodePng(await readFile(result.path)).rgba;
  assert.equal(pixels.readUInt32BE(0), 0x4076d6ff);
  assert.equal(pixels.readUInt32BE(4), 0x707070ff);
  assert.equal(pixels.readUInt32BE(12), 0xef254aff);
  assert.equal((await diff({ before, after: before, out: out + '3' })).match, true);
  assert.equal((await diff({ before, after, out: out + '4', threshold: 21 })).differentPixels, 1);
  await assert.rejects(diff({ before, after, out }), { code: 'OUTPUT_EXISTS' });
});

test('invalid limits, blank coverage and incompatible environments do not produce a diff', async t => {
  const dir = await folder(t);
  const before = join(dir, 'a'), out = join(dir, 'diff');
  await shot(before);
  const top = { x: 0, y: 0, width: 2, height: 1 };
  for (const options of [{ threshold: 256 }, { threshold: -1 }, { threshold: 0.1 }, { maxDiffPixels: -1 },
    { mask: Array(129).fill(top) }, { mask: [{ ...top, width: 0 }] }, { mask: [{ ...top, x: 1 }] },
    { mask: [top, { ...top, y: 1 }] }]) {
    await assert.rejects(diff({ before, after: before, out, ...options }), { code: 'INVALID_OPTIONS' });
  }
  const variants: Partial<ImageInfo>[] = [{ scale: 3 }, { appearance: 'dark' }, { elementId: 'a' },
    { platform: 'ios', source: 'drawHierarchy' }];
  for (const [i, variant] of variants.entries()) {
    const after = join(dir, 'b' + i);
    await shot(after, blank, variant);
    await assert.rejects(diff({ before, after, out }), { code: 'INCOMPATIBLE_IMAGES' });
  }
  await shot(before + '1', blank, { elementId: 'a', rootWidth: 3 });
  await shot(before + '2', blank, { elementId: 'b', rootWidth: 3, rect: { ...metadata.image.rect, x: 1 } });
  await assert.rejects(diff({ before: before + '1', after: before + '2', out }), { code: 'INCOMPATIBLE_IMAGES' });
  assert.ok(!(await readdir(dir)).some(f => f.startsWith('diff')));
});

test('rejects missing, corrupt, replaced or oversized inputs', async t => {
  const dir = await folder(t);
  const before = join(dir, 'a'), after = join(dir, 'b'), out = join(dir, 'diff');
  const compare = () => diff({ before, after, out });
  await shot(before);
  await assert.rejects(compare(), { code: 'INVALID_METADATA' });
  await shot(after);
  const json = await readFile(after + '.json');
  const edited = JSON.parse(json.toString());
  edited.metadata.sessionId = 'other';
  await writeFile(after + '.json', JSON.stringify(edited));
  await assert.rejects(compare(), { code: 'INVALID_METADATA' });
  await truncate(after + '.json', 65537);
  await assert.rejects(compare(), { code: 'INVALID_METADATA' });
  await writeFile(after + '.json', json);
  await writeFile(after, encodePng({ width: 2, height: 2, rgba: Buffer.alloc(16, 255) }));
  await assert.rejects(compare(), { code: 'INVALID_METADATA' });
  // Swapping both the PNG and its plain checksum must not attach a
  // different session's metadata to the replacement.
  const replacement = await shot(join(dir, 'third'), Buffer.alloc(16, 255));
  const swapped = JSON.parse(json.toString());
  const other = JSON.parse(await readFile(replacement.metadataPath, 'utf8'));
  await writeFile(after + '.json', JSON.stringify({ ...swapped, sha256: other.sha256, bytes: other.bytes }));
  await assert.rejects(compare(), { code: 'INVALID_METADATA' });
  await writeFile(after + '.json', json);
  await truncate(after, MAX_PNG_BYTES + 1);
  await assert.rejects(compare(), { code: 'INVALID_PNG' });
});

test('the local comparison budget is released on failures as well as success', async t => {
  const dir = await folder(t);
  const before = join(dir, 'a'), out = join(dir, 'diff');
  await shot(before);
  const first = diff({ before, after: before, out });
  const missing = diff({ before, after: join(dir, 'missing'), out: out + '2' });
  await Promise.all([first, assert.rejects(missing, { code: 'INVALID_METADATA' }),
    assert.rejects(diff({ before, after: before, out: out + '3' }), { code: 'ARTIFACT_IO' })]);
  assert.equal((await diff({ before, after: before, out: out + '3' })).match, true);
});
