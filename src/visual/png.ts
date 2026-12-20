import { createHash } from 'node:crypto';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { MAX_PIXELS, MAX_PNG_BYTES, MAX_SIDE, VisualError } from '../visual-api.js';

const signature = Buffer.from('89504e470d0a1a0a', 'hex');
type Pixels = { width: number; height: number; rgba: Buffer };

function check(valid: boolean): asserts valid {
  if (!valid) throw new VisualError('INVALID_PNG', 'Повреждённый, слишком большой или неподдерживаемый PNG');
}

function inflate(data: Buffer, maxOutputLength: number) {
  try {
    // @types/node omits the result overload for info:true.
    const result = inflateSync(data, { maxOutputLength, info: true }) as unknown as {
      buffer: Buffer; engine: { bytesWritten: number };
    };
    check(result.engine.bytesWritten === data.length);
    return result.buffer;
  } catch {
    throw new VisualError('INVALID_PNG', 'Повреждённый или избыточный поток PNG');
  }
}

function paeth(a: number, b: number, c: number) {
  const x = Math.abs(b - c), y = Math.abs(a - c), z = Math.abs(a + b - 2 * c);
  return x <= y && x <= z ? a : y <= z ? b : c;
}

function pixels(raw: Buffer, width: number, height: number, channels: number) {
  const stride = width * channels + 1;
  check(raw.length === height * stride);
  const rgba = Buffer.allocUnsafe(width * height * 4);
  let dest = 0;
  for (let y = 0; y < height; y++) {
    const start = y * stride + 1, end = (y + 1) * stride;
    const filter = raw[start - 1]!;
    check(filter <= 4);
    if (filter) {
      for (let i = start; i < end; i++) {
        const left = i < start + channels ? 0 : raw[i - channels]!;
        const up = y === 0 ? 0 : raw[i - stride]!;
        const corner = y === 0 || i < start + channels ? 0 : raw[i - stride - channels]!;
        const delta = filter === 1 ? left : filter === 2 ? up :
          filter === 3 ? (left + up) >> 1 : paeth(left, up, corner);
        raw[i] = raw[i]! + delta;
      }
    }
    if (channels === 4) {
      raw.copy(rgba, dest, start, end);
      dest += width * 4;
    } else {
      for (let i = start; i < end; i += 3) {
        rgba[dest++] = raw[i]!;
        rgba[dest++] = raw[i + 1]!;
        rgba[dest++] = raw[i + 2]!;
        rgba[dest++] = 255;
      }
    }
  }
  return rgba;
}

// ImageIO emits an Exif directory even for a freshly created sRGB bitmap.
// Only accept inline numeric colour/size tags and the default orientation.
function checkExif(data: Buffer, width: number, height: number) {
  const little = data.toString('latin1', 0, 2) === 'II';
  const short = (i: number) => little ? data.readUInt16LE(i) : data.readUInt16BE(i);
  const long = (i: number) => little ? data.readUInt32LE(i) : data.readUInt32BE(i);
  check(data.length >= 14 && data.length <= 256 && (little || short(0) === 0x4d4d) && short(2) === 42 && long(4) === 8);
  const allowed = new Map([[0x112, 1], [0xa001, 1], [0xa002, width], [0xa003, height]]);
  let pos = 8;
  for (;;) {
    check(pos + 6 <= data.length);
    const end = pos + 2 + short(pos) * 12;
    check(end + 4 <= data.length && long(end) === 0);
    let child = false;
    for (let i = pos + 2; i < end; i += 12) {
      const tag = short(i), type = short(i + 2);
      check(long(i + 4) === 1 && (type === 3 || type === 4));
      if (tag === 0x8769) {
        check(pos === 8 && !child && type === 4 && long(i + 8) === end + 4);
        child = true;
      } else {
        check(allowed.get(tag) === (type === 3 ? short(i + 8) : long(i + 8)));
        allowed.delete(tag);
      }
    }
    pos = end + 4;
    if (!child) break;
  }
  check(pos === data.length);
}

// Only the RGB/RGBA subset produced by the two hosts. Never interpret arbitrary
// text, embedded thumbnails, animation frames or a second transparency channel.
export function decodePng(png: Buffer) {
  check(png.length <= MAX_PNG_BYTES && png.subarray(0, 8).equals(signature));
  const parts: Buffer[] = [];
  const seen = new Set<string>();
  let width = 0, height = 0, channels = 0, profile = 'sRGB';
  for (let offset = 8; offset + 12 <= png.length;) {
    const length = png.readUInt32BE(offset);
    const end = offset + 8 + length;
    check(end + 4 <= png.length && crc32(png.subarray(offset + 4, end)) === png.readUInt32BE(end));
    const type = png.toString('latin1', offset + 4, offset + 8);
    const data = png.subarray(offset + 8, end);
    check(offset !== 8 || type === 'IHDR');
    check(type === 'IDAT' || (!seen.has(type) && (!parts.length || type === 'IEND')));
    seen.add(type);
    offset = end + 4;
    switch (type) {
      case 'IHDR':
        check(length === 13 && data[8] === 8 && (data[9] === 2 || data[9] === 6) && data.readUIntBE(10, 3) === 0);
        width = data.readUInt32BE(0);
        height = data.readUInt32BE(4);
        check(width > 0 && height > 0 && width <= MAX_SIDE && height <= MAX_SIDE && width * height <= MAX_PIXELS);
        channels = data[9] === 2 ? 3 : 4;
        break;
      case 'sBIT':
        check(length === channels && data.every(n => n > 0 && n <= 8));
        break;
      case 'sRGB':
        check(!seen.has('iCCP') && length === 1 && data[0]! <= 3);
        break;
      case 'gAMA':
        check(length === 4 && data.readUInt32BE() === 45455);
        break;
      case 'cHRM':
        check(length === 32 && [31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000]
          .every((n, i) => data.readUInt32BE(i * 4) === n));
        break;
      case 'pHYs':
        check(length === 9 && data[8]! <= 1);
        break;
      case 'eXIf':
        checkExif(data, width, height);
        break;
      case 'iCCP': {
        const zero = data.indexOf(0);
        check(!seen.has('sRGB') && zero > 0 && zero <= 79 && data[zero + 1] === 0);
        const icc = inflate(data.subarray(zero + 2), 65536);
        check(icc.length >= 128 && icc.readUInt32BE() === icc.length &&
          icc.toString('latin1', 16, 20) === 'RGB ' && icc.toString('latin1', 36, 40) === 'acsp');
        profile = createHash('sha256').update(icc).digest('hex');
        break;
      }
      case 'IDAT':
        check(parts.length < 16384);
        parts.push(data);
        break;
      case 'IEND': {
        check(length === 0 && offset === png.length && parts.length > 0);
        const raw = inflate(Buffer.concat(parts), height * (width * channels + 1));
        return { width, height, profile, rgba: pixels(raw, width, height, channels) };
      }
      default:
        check(false);
    }
  }
  throw new VisualError('INVALID_PNG', 'Нет завершающего блока PNG');
}

function chunk(type: string, data: Buffer) {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}

export function encodePng({ width, height, rgba }: Pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const stride = width * 4;
  const rows = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) rgba.copy(rows, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  const png = Buffer.concat([signature, chunk('IHDR', header), chunk('sRGB', Buffer.of(0)),
    chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
  check(png.length <= MAX_PNG_BYTES);
  return png;
}
