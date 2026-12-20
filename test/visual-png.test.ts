import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { decodePng, encodePng } from '../src/visual/png.js';

function chunk(name: string, payload: number[]) {
  const data = Buffer.from([...Buffer.from(name), ...payload]);
  const result = Buffer.alloc(data.length + 8);
  result.writeUInt32BE(payload.length);
  data.copy(result, 4);
  result.writeUInt32BE(crc32(data), result.length - 4);
  return result;
}

const signature = Buffer.from('89504e470d0a1a0a', 'hex');
function header(width = 2, height = 1, type = 2, interlace = 0) {
  return chunk('IHDR', [0, 0, width >> 8, width, 0, 0, height >> 8, height, 8, type, 0, 0, interlace]);
}
const end = chunk('IEND', []);
const row = [0, 15, 25, 255, 30, 10, 5];
function png(...parts: Buffer[]) {
  return Buffer.concat([signature, ...parts, end]);
}
const compressed = [...deflateSync(Buffer.from(row))];
const idat = chunk('IDAT', compressed);

test('RGB, split IDAT and Android colour information', () => {
  const image = decodePng(png(header(), chunk('sRGB', [0]), chunk('sBIT', [8, 8, 8]),
    chunk('IDAT', compressed.slice(0, 4)), chunk('IDAT', compressed.slice(4))));
  assert.equal(image.width, 2);
  assert.equal(image.height, 1);
  assert.deepEqual([...image.rgba], [15, 25, 255, 255, 30, 10, 5, 255]);
});

test('Apple ImageIO Exif contains sRGB dimensions and no rotation', () => {
  const exif = Buffer.from('4d4d002a00000008000187690004000000010000001a000000000003' +
    'a00100030000000100010000a00200040000000100000002a0030004000000010000000100000000', 'hex');
  const apple = () => png(header(), chunk('sRGB', [0]), chunk('eXIf', [...exif]), idat);
  assert.equal(decodePng(apple()).width, 2);
  exif.writeUInt32BE(5, 48);
  assert.throws(() => decodePng(apple()), { code: 'INVALID_PNG' });
});

test('RGBA reconstruction uses all five row filters, modulo 256 and preceding pixels', () => {
  const data = [
    0, 20, 30, 50, 255, 90, 80, 60, 110,
    1, 20, 30, 50, 255, 70, 50, 10, 111,
    2, 0, 0, 0, 0, 0, 0, 0, 0,
    3, 10, 15, 25, 128, 35, 25, 5, 184,
    4, 0, 0, 0, 0, 0, 0, 0, 0,
  ];
  const image = decodePng(png(header(2, 5, 6), chunk('IDAT', [...deflateSync(Buffer.from(data))])));
  assert.deepEqual([...image.rgba], Array(5).fill([20, 30, 50, 255, 90, 80, 60, 110]).flat());
  assert.deepEqual(decodePng(encodePng(image)).rgba, image.rgba);
});

test('rejects malformed, oversized and unsupported PNGs before use', () => {
  const valid = png(header(), idat);
  const corrupt = Buffer.from(valid);
  corrupt[32] = corrupt[32]! ^ 1;
  const badSize = Buffer.from(valid);
  badSize.writeUInt32BE(0xffffffff, 33);
  const invalid = [
    valid.subarray(1), valid.subarray(0, -1), Buffer.concat([valid, end]), corrupt, badSize,
    png(header()), png(header(), header(), idat), png(idat, header()), png(header(0), idat),
    png(header(8193), idat), png(header(4096, 4096), idat), png(header(2, 1, 0), idat),
    png(header(2, 1, 2, 1), idat), png(header(), chunk('tRNS', [0, 0, 0, 0, 0, 0]), idat),
    png(header(), chunk('acTL', []), idat), png(header(), chunk('tEXt', [65, 0, 66]), idat),
    png(header(), idat, chunk('sRGB', [0]), idat), png(header(), chunk('IDAT', [...compressed, 0])),
    png(header(), chunk('IDAT', compressed.slice(0, -1))),
    ...[Buffer.alloc(6), Buffer.alloc(1 << 20), Buffer.from([5, ...row.slice(1)])]
      .map(data => png(header(), chunk('IDAT', [...deflateSync(data)]))),
    Buffer.alloc(8 * 1024 * 1024 + 1),
  ];
  for (const [i, input] of invalid.entries()) {
    assert.throws(() => decodePng(input), { code: 'INVALID_PNG' }, 'input ' + i);
  }
});
