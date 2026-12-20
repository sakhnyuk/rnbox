import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { helloSchema, hostCommandFor, responseSchema } from '../src/protocol.js';
import { commandSchema } from '../src/commands.js';

for (const platform of ['android', 'ios'] as const) {
  test(platform + ' screen frames are strict and bounded', () => {
    const lines = readFileSync(new URL('../../examples/screen-' + platform + '.jsonl', import.meta.url), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    helloSchema.parse(lines[0]);
    const host = hostCommandFor(platform);
    for (let i = 1; i < lines.length; i += 2) {
      const { request } = host.parse(lines[i]);
      const reply = responseSchema.parse(lines[i + 1]);
      assert.equal(reply.requestId, request.requestId);
      assert.equal(reply.op, request.op);
      assert.ok(!host.safeParse({ request: { ...request, out: '/tmp/a.png' } }).success);
      assert.ok(!responseSchema.safeParse({ ...reply, path: 'file' }).success);
      if (reply.ok && reply.op === 'screenshot') {
        assert.equal(Buffer.from(reply.png, 'base64').readUInt32BE(16), reply.image.rect.width);
        for (const extra of [{ rootWidth: 8193 }, { rootWidth: 8192, rootHeight: 8192 }, { scale: 0 },
          { rect: { x: 2, y: 0, width: 1, height: 1 } }]) {
          assert.ok(!responseSchema.safeParse({ ...reply, image: { ...reply.image, ...extra } }).success);
        }
        assert.ok(!responseSchema.safeParse({ ...reply, png: 'AA A' }).success);
      }
      if (request.op === 'screenshot' && request.ref) {
        assert.ok(!host.safeParse({ request: { ...request, revision: 2 } }).success);
        assert.ok(!commandSchema.safeParse({ op: 'screenshot', target: 'A', testID: 'id', ref: request.ref }).success);
      }
    }
  });
}
