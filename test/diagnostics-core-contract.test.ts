import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { helloSchema, requestSchema, responseSchema } from '../src/protocol.js';

test('diagnostics capability is not a request or a response', () => {
  assert.equal(helloSchema.safeParse({ version: 1, hostRunId: 'run', capabilities: ['diagnostics'], sharedResources: [] }).success, true);
  const request = { version: 1, hostRunId: 'run', sessionId: 'A', requestId: 'r', generation: 1, op: 'diagnostics' };
  assert.equal(requestSchema.safeParse({ ...request, timeoutMs: 1 }).success, false);
  assert.equal(responseSchema.safeParse({ ...request, ok: true }).success, false);
});

import { diagnosticFrameSchema, jsSignalSchema, metroMessageSchema, sourceFrameSchema } from '../src/diagnostics-protocol.js';

function frames(name: string) {
  return readFileSync(new URL('../../examples/diagnostics-' + name + '.jsonl', import.meta.url), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line));
}

test('diagnostics wire examples and ownership boundaries', () => {
  for (const platform of ['android', 'ios']) {
    const [hello, ...messages] = frames(platform);
    assert.ok(helloSchema.parse(hello).capabilities.includes('diagnostics'));
    for (const message of messages) {
      assert.deepEqual(diagnosticFrameSchema.parse(message), message);
      assert.equal(responseSchema.safeParse(message).success, false);
      assert.equal(diagnosticFrameSchema.safeParse({ ...message, op: 'inspect' }).success, false);
    }
    const { requestId, ...missing } = messages[0];
    assert.equal(diagnosticFrameSchema.safeParse(missing).success, false);
    assert.equal(jsSignalSchema.safeParse(missing.diagnostic).success, false);
  }
  for (const event of frames('js')) {
    assert.deepEqual(jsSignalSchema.parse(event), event);
    for (const extra of [{ sessionId: 'a' }, { token: 'secret' }, { reason: 'arbitrary' }, { source: 'native' }]) {
      assert.equal(jsSignalSchema.safeParse({ ...event, ...extra }).success, false);
    }
  }
  for (const message of frames('metro')) assert.deepEqual(metroMessageSchema.parse(message), message);
  const [js] = frames('js');
  assert.equal(jsSignalSchema.safeParse({ ...js, frames: Array(9).fill(js.frames[0]) }).success, false);
  for (const file of ['../foo', 'a/../b', 'foo?token=hello', '/tmp/path', 'https://host', 'file#key']) {
    assert.equal(sourceFrameSchema.safeParse({ file, line: 1 }).success, false);
  }
});

test('only normal console logs carry logDropped, independently of generic loss', () => {
  const signal = { source: 'console', stage: 'runtime', code: 'CONSOLE_LOG', logDropped: 1 };
  assert.deepEqual(jsSignalSchema.parse(signal), signal);
  assert.ok(jsSignalSchema.safeParse({ ...signal, dropped: 9 }).success);
  for (const logDropped of [-1, 0, 0.5, '1', 2147483648]) {
    assert.equal(jsSignalSchema.safeParse({ ...signal, logDropped }).success, false);
  }
  for (const code of ['CONSOLE_WARNING', 'CONSOLE_ERROR']) {
    assert.equal(jsSignalSchema.safeParse({ ...signal, code }).success, false);
  }
});
