import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { helloSchema, hostCommandFor, responseSchema } from '../src/protocol.js';
import { SessionModel } from '../src/sessions.js';

for (const platform of ['android', 'ios'] as const) {
  test(`${platform} frames use strict v1, including a delayed destroy`, () => {
    const [hello, ...frames] = readFileSync(new URL(`../../examples/${platform}.jsonl`, import.meta.url), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    const host = helloSchema.parse(hello);
    assert.equal(host.platform ?? 'android', platform);
    const hostCommandSchema = hostCommandFor(host.platform);
    const model = new SessionModel(host);
    const other = hostCommandFor(platform === 'ios' ? 'android' : 'ios');
    assert.equal(other.safeParse(frames[0]).success, false);
    for (let i = 0; i < frames.length; i += 2) {
      const { request, runtime } = hostCommandSchema.parse(frames[i]);
      const reply = responseSchema.parse(frames[i + 1]);
      assert.equal(hostCommandSchema.safeParse({ request, runtime: runtime ? undefined : frames[0].runtime }).success, false);
      const rejection = model.enqueue(request);
      if (rejection) {
        assert.ok(!reply.ok && reply.error.code === 'STALE_SESSION');
        assert.equal(rejection.error.code, reply.error.code);
        assert.equal(request.requestId, reply.requestId);
      } else {
        assert.deepEqual(model.dispatch(request.requestId), request);
        assert.deepEqual(model.receive(reply), reply);
      }
    }
    assert.equal(model.list()[0]?.generation, 2);
  });
}

test('reject unknown platforms and noncanonical or cross-platform URLs', () => {
  const [hello, frame] = readFileSync(new URL('../../examples/ios.jsonl', import.meta.url), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line));
  assert.equal(helloSchema.safeParse({ ...hello, platform: 'web' }).success, false);
  const ios = hostCommandFor('ios');
  const original = frame.runtime.bundleUrl;
  for (const [from, to] of [['ios', 'android'], ['50101', '0'], ['50101', '65536'],
    ['127.0.0.1', '10.0.2.2'], ['127.0.0.1', 'user@127.0.0.1'], ['http', 'https'],
    ['lazy=false', 'lazy=false#'], ['index', 'other']] as const) {
    frame.runtime.bundleUrl = original.replace(from, to);
    assert.equal(ios.safeParse(frame).success, false, frame.runtime.bundleUrl);
  }
});
