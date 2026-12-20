import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { bridgeReplyFor, bridgeRequestSchema } from '../src/devtools-protocol.js';
import { helloSchema, hostCommandFor, requestSchema, responseSchema } from '../src/protocol.js';
import { SessionModel } from '../src/sessions.js';

function frames(name: string) {
  return readFileSync(new URL('../../examples/devtools-' + name + '.jsonl', import.meta.url), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line));
}

for (const platform of ['android', 'ios'] as const) {
  test(platform + ' DevTools frames round-trip with v1 session addressing', () => {
    const [hello, ...lines] = frames(platform);
    const model = new SessionModel(helloSchema.parse(hello));
    assert.equal(hello.capabilities.includes('back'), platform === 'android');
    for (let i = 0; i < lines.length; i += 2) {
      const { request } = hostCommandFor(platform).parse(lines[i]);
      const rejected = model.enqueue(request);
      if (platform === 'ios' && request.op === 'back') {
        assert.equal(rejected?.error.code, 'UNSUPPORTED');
        assert.equal(model.dispatch(request.requestId), undefined);
        const direct = responseSchema.parse(lines[i + 1]);
        assert.ok(!direct.ok && direct.op === 'back' && direct.error.code === 'UNSUPPORTED');
        continue;
      }
      assert.equal(rejected, undefined);
      assert.deepEqual(model.dispatch(request.requestId), request);
      assert.deepEqual(model.receive(lines[i + 1]), lines[i + 1]);
    }
    const inspect = lines[3];
    for (const extra of [{ text: 'secret' }, { value: 'secret' }, { react: { components: [] } }]) {
      const invalid = structuredClone(inspect);
      Object.assign(invalid.tree.nodes[1], extra);
      assert.equal(responseSchema.safeParse(invalid).success, false);
    }
    assert.equal(requestSchema.safeParse({ ...lines[4].request, tag: 18 }).success, false);
    assert.equal(requestSchema.safeParse({ ...lines[2].request, react: false }).success, false);
  });
}

test('runtime replies are bound to a single call and an operation-specific result', () => {
  const lines = frames('js');
  for (let i = 0; i < lines.length; i += 2) {
    const request = bridgeRequestSchema.parse(lines[i]);
    const response = bridgeReplyFor(request);
    assert.deepEqual(response.parse(lines[i + 1]), lines[i + 1]);
    assert.equal(response.safeParse({ ...lines[i + 1], id: 'different' }).success, false);
    assert.equal(bridgeRequestSchema.safeParse({ ...request, sessionId: 'another' }).success, false);
  }
  for (const tags of [[1, 1], [0], Array.from({ length: 513 }, (_, i) => i + 1)]) {
    assert.equal(bridgeRequestSchema.safeParse({ ...lines[0], tags }).success, false);
  }
  const network = lines.find(line => line.result?.requests);
  network.result.requests[0].url = 'https://example.invalid/?token=secret';
  assert.equal(bridgeReplyFor(lines.find(line => line.op === 'network')).safeParse(network).success, false);
});

test('partial results distinguish unavailable timing and enforce the UTF-8 budget', () => {
  const lines = frames('js');
  const profile = bridgeReplyFor(lines.find(req => req.op === 'profile'));
  const result = { source: 'react', active: true, timing: false, commits: 1, top: [],
    scanMs: 0, dropped: 0, omitted: 0, reason: 'React timing unavailable' };
  const reply = { id: lines.find(req => req.op === 'profile').id, ok: true, result };
  assert.ok(profile.safeParse(reply).success);
  assert.equal(profile.safeParse({ ...reply, result: { ...result, inclusiveMs: 0 } }).success, false);
  const request = lines.find(req => req.op === 'react');
  const react = bridgeReplyFor(request);
  const components = Array.from({ length: 512 }, (_, i) => ({ name: '項'.repeat(200), id: i + 1 }));
  const oversized = { id: request.id, ok: true, result: { source: 'react', components, commitSeq: 2, omitted: 0 } };
  assert.ok(JSON.stringify(oversized).length < 256 * 1024);
  assert.equal(react.safeParse(oversized).success, false);
  assert.ok(react.safeParse({ ...oversized, result: { ...oversized.result, components: components.slice(0, 100),
    omitted: 412 } }).success);
});

test('a v1 host without React receives no extended inspect frame', () => {
  const [hello, create, created, inspect] = frames('android');
  const model = new SessionModel({ ...hello, capabilities: ['create', 'inspect'] });
  assert.equal(model.enqueue(create.request), undefined);
  model.dispatch(create.request.requestId);
  assert.deepEqual(model.receive(created), created);
  assert.equal(model.enqueue(inspect.request)?.error.code, 'UNSUPPORTED');
  assert.equal(model.dispatch(inspect.request.requestId), undefined);
  const { react, ...plain } = inspect.request;
  assert.equal(model.enqueue(plain), undefined);
  assert.deepEqual(model.dispatch(plain.requestId), plain);
});
