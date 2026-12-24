import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { appMessage, checkCommand, checkResult, configure, hostMessage, localRequest, target } from '@rnbox/client/session';
import { exampleResults } from './embedded-fixture.js';
import { traceFixture } from './emb-contract-trace-fixture.js';

for (const platform of ['android','ios'] as const) {
  test(platform + ' requires exact scope, live coverage and strict v7 frames', () => {
    const { hello, press } = traceFixture(platform);
    const { platform: os, appId, ...ready } = hello;
    assert(appMessage.safeParse(ready).success);
    for (const change of [{ policy: {} }, { version: 6 }, { binding: { ...hello.binding, token: 'x' } },
      { unavailable: ['inspect'] }, { missing: [] }, { networkSources: undefined }])
      assert(!appMessage.safeParse({ ...ready, ...change }).success);
    assert(!target.safeParse({ ...hello, platform: platform === 'ios' ? 'android' : 'ios' }).success);
    const { runtime, connectionId, projectId } = hello.binding;
    const event = { type: 'configure', platform, scope: { runtime, connectionId } };
    assert(configure.safeParse(event).success);
    assert(!configure.safeParse({ ...event, policy: {} }).success);
    const base = { version: 7, binding: hello.binding, id: randomUUID(), command: press };
    const local = { ...base, projectId, op: 'call', deadline: Date.now() + 5000 };
    assert(!localRequest.safeParse(local).success);
    const frame = { ...base, type: 'request', timeoutMs: 1000 };
    assert(hostMessage.safeParse(frame).success);
    assert(!hostMessage.safeParse({ ...frame, timeoutMs: 500 }).success);
    assert(!hostMessage.safeParse({ ...frame, command: { ...press, op: 'fill', value: 'x' } }).success);
    assert.throws(() => checkCommand(hello, { op: 'press', ref: { ...press.ref, runtime: randomUUID() } }), { code: 'STALE_REF' });
  });
}

test('local projection keeps readable props, state and plain log text while isolating protected input', () => {
  const { hello } = traceFixture('android');
  const { react, logs, inspect } = exampleResults();
  const fields = ['author', 'isPinned', 'shipping', 'spinner', 'state[0]'].map(name => ({ name, value: 'Ready' }));
  react.components[0]!.props = [...fields, { name: 'accessToken', value: 'dummy' }];
  react.components.push({ id: 2, name: 'Input', reason: 'Protected input', props: fields });
  const value = checkResult(hello, { op: 'react' }, react, randomUUID());
  assert('components' in value);
  assert.deepEqual(value.components[0]!.props, fields);
  assert(!value.components[1]!.props);
  assert.equal(react.components[0]!.props.length, fields.length + 1);
  inspect.nodes[0]!.secure = true;
  assert.throws(() => checkResult(hello, { op: 'inspect' }, inspect, randomUUID()));
  const page = { ...logs, nextCursor: 2, events: ['Shipping ready', 'Authorization: Bearer dummy'].map((message, i) =>
    ({ seq: i + 1, at: 10, source: 'console', code: 'LOG', level: 'info', message })) };
  for (const op of ['logs', 'errors'] as const) {
    const result = checkResult(hello, { op }, page, randomUUID());
    assert('events' in result);
    assert.deepEqual(result.events.map(e => e.message), ['Shipping ready', '[redacted]']);
    assert.throws(() => checkResult(hello, { op, since: 1 }, page, randomUUID()));
    assert.throws(() => checkResult(hello, { op, historyId: randomUUID() }, page, randomUUID()));
  }
});
