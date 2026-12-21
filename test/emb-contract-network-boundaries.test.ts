import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { networkLimits } from '@rnbox/client';
import * as wire from '@rnbox/client/embedded';
import { exampleAction } from './embedded-fixture.js';
import { networkFixture } from './emb-contract-network-fixture.js';

for (const platform of ['android', 'ios'] as const) {
  test(platform + ' plain details reject ungranted readiness and unrequested replies', () => {
    const { config, hello, exchanges } = networkFixture(platform);
    const { get, select, preview, snapshot } = exchanges;
    const peer = wire.peer.parse({ ...hello, connectionId: randomUUID() });
    assert(wire.config.safeParse(config).success);
    assert(snapshot.response.result.action === 'list');
    for (const extension of ['correlation', 'transport'] as const) {
      const extensions = [extension];
      const advertised = { ...hello.networkInspector, extensions: {
        [extension]: { ready: false, reason: 'missingHandler' },
      } };
      assert(!wire.hello.safeParse({ ...hello, networkInspector: advertised }).success);
      assert.throws(() => wire.checkIntent(peer, {
        query: { action: 'start', capture: 'details', policy: 'relay', extensions },
      }), { code: 'UNSUPPORTED' });
      for (const { request, response } of [preview, select, get]) {
        const { result } = response;
        assert(result.action === 'get');
        assert(wire.validInspectorResponse(request, response));
        const sections = { ...result.sections, [extension]: { state: 'pending', dropped: 0 } };
        assert(!wire.validInspectorResponse(request, { ...response, result: { ...result, sections } }));
      }
    }
    const result = snapshot.response.result;
    const rows = result.rows.map(row => ({ ...row, actionId: randomUUID() }));
    assert(!wire.validInspectorResponse(snapshot.request, { ...snapshot.response, result: { ...result, rows } }));
  });
}

test('ordinary press and fill reject injected attribution in both directions', () => {
  const ref = { runtime: randomUUID(), root: randomUUID(), element: randomUUID(), testID: 'editor' };
  for (const op of ['press', 'fill'] as const) {
    const command = { op, ref, ...(op === 'fill' && { value: '' }) };
    const request = { id: randomUUID(), timeoutMs: 1000, command };
    assert(wire.request.safeParse(request).success);
    assert(wire.reply[op].safeParse(exampleAction).success);
    for (const field of ['ticket', 'actionId', 'owner', 'captureId']) {
      const extra = { [field]: randomUUID() };
      assert(!wire.request.safeParse({ ...request, command: { ...command, ...extra } }).success);
      assert(!wire.reply[op].safeParse({ ...exampleAction, ...extra }).success);
    }
  }
});

test('response limit counts escaped UTF-8, the envelope and the IPC newline', () => {
  const { request, response } = networkFixture().exchanges.get;
  const headers = { request: Array.from({ length: 10 }, () => ({
    name: 'content-type', value: '\u0001'.repeat(networkLimits.stringBytes),
  })), response: [] };
  const frame = { ...response, result: { ...response.result, sections: { headers } } };
  const bytes = () => Buffer.byteLength(JSON.stringify(frame)) + 1;
  const pad = { name: 'content-type', value: 'λ🚀' };
  headers.request.push(pad);
  const left = networkLimits.responseBytes - bytes();
  pad.value += '\u0001'.repeat(Math.floor(left / 6)) + 'x'.repeat(left % 6);
  assert.equal(bytes(), networkLimits.responseBytes);
  assert(wire.validInspectorResponse(request, frame));
  pad.value += 'x';
  assert.equal(bytes(), networkLimits.responseBytes + 1);
  assert(wire.inspectorResponse.safeParse(frame).success);
  assert(!wire.validInspectorResponse(request, frame));
});
