import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { networkLimits } from '@rnbox/client';
import * as wire from '@rnbox/client/embedded';
import { exampleAction } from './embedded-fixture.js';
import { networkFixture } from './emb-contract-network-fixture.js';

for (const platform of ['android', 'ios'] as const) {
  test(platform + ' v3 rejects extension grants, requests and unrequested replies at every boundary', () => {
    const { config, hello, exchanges } = networkFixture(platform);
    const { start, get, select, preview, snapshot } = exchanges;
    const { installation } = config;
    const { policy } = installation;
    const profile = policy.networkInspector;
    const route = profile.routes[0]!;
    const connectionId = randomUUID();
    const peer = { ...hello, connectionId };
    assert(wire.configV3.safeParse(config).success);
    assert(wire.peerV3.safeParse(peer).success);
    const { op, captureId, generation, ...query } = start.request.command;
    const ipc = {
      version: 1, platform, connectionId, runtime: hello.runtime, installationId: installation.installationId,
      id: randomUUID(), deadline: Date.now() + 5000, op: 'inspector', owner: { kind: 'context', id: randomUUID() },
      intent: { query },
    };
    assert(wire.ipcRequest.safeParse(ipc).success);
    assert(get.request.command.action === 'get');
    assert(snapshot.response.result.action === 'list');
    for (const extension of ['correlation', 'transport']) {
      const extensions = [extension];
      const networkInspector = { ...profile, routes: [{ ...route, extensions }] };
      const changed = { ...installation, policy: { ...policy, networkInspector } };
      assert(!wire.installationV3.safeParse(changed).success);
      assert(!wire.configV3.safeParse({ ...config, installation: changed }).success);
      const advertised = { ...hello.networkInspector, extensions: { [extension]: { ready: true } } };
      assert(!wire.helloV3.safeParse({ ...hello, networkInspector: advertised }).success);
      assert(!wire.peerV3.safeParse({ ...peer, networkInspector: advertised }).success);
      assert(!wire.ipcRequest.safeParse({ ...ipc, intent: { query: { ...query, extensions } } }).success);
      assert(!wire.requestV3.safeParse({ ...start.request, command: { ...start.request.command, extensions } }).success);
      assert(!wire.requestV3.safeParse({
        ...get.request, command: { ...get.request.command, selection: { include: ['timing', extension] } },
      }).success);
      for (const { request, response } of [preview, select, get]) {
        const { result } = response;
        assert(result.action === 'get');
        assert(wire.validInspectorResponse(request, response));
        const sections = { ...result.sections, [extension]: { state: 'pending' } };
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
    assert(wire.requestV3.safeParse(request).success);
    assert(wire.reply[op].safeParse(exampleAction).success);
    for (const field of ['ticket', 'actionId', 'owner', 'captureId']) {
      const extra = { [field]: randomUUID() };
      assert(!wire.requestV3.safeParse({ ...request, command: { ...command, ...extra } }).success);
      assert(!wire.reply[op].safeParse({ ...exampleAction, ...extra }).success);
    }
  }
});

test('v3 response limit counts escaped UTF-8, the envelope and the IPC newline', () => {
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
