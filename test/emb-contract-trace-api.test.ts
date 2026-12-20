import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { correlation, directAction, networkPolicyV4, networkStartV4, transport } from '@rnbox/client';
import * as wire from '@rnbox/client/embedded';
import { traceFixture } from './emb-contract-trace-fixture.js';

for (const platform of ['android','ios'] as const) {
  for (const extensions of [['correlation'], ['transport'], ['correlation','transport']] as const) {
    test(platform + ' explicit v4 ' + extensions.join('+') + ' requires a matching live declaration', () => {
      const { config, hello, start, get, scope, result, refusal } = traceFixture(platform, [...extensions]);
      assert.equal(wire.bridgeVersion(config.installation.policy), 4);
      assert(wire.configV4.safeParse(config).success);
      assert(!wire.configV3.safeParse({ ...config, version: 3 }).success);
      const peer = wire.peerV4.parse({ ...hello, connectionId: randomUUID() });
      assert(!wire.helloV3.safeParse({ ...hello, version: 3 }).success);
      assert(wire.requestV4.safeParse(start).success);
      assert(!wire.requestV3.safeParse(start).success);
      assert(wire.validInspectorResponseV4(start, refusal));
      assert(wire.validInspectorResponseV4(start, { id: start.id, ok: true,
        result: { ...scope, action: 'start', cursor: 0 } }));
      assert(wire.requestV4.safeParse(get).success);
      const response = { id: get.id, ok: true, result };
      assert(wire.validInspectorResponseV4(get, response));
      assert(get.command.action === 'get');
      const intent = { query: get.command, expected: scope };
      assert.deepEqual(wire.checkedResult(peer, intent, result), result);
      for (const selection of [{}, { include: ['timing'] as ['timing'] }, { section: 'response' as const, select: '/id' }])
        assert(!wire.validInspectorResponseV4({ ...get, command: { ...get.command, selection } }, response));
      assert(!wire.validInspectorResponseV4(get, { ...response, result: { ...result, generation: 2 } }));
      for (const key of extensions) {
        const blocked = structuredClone(peer);
        blocked.networkInspector!.extensions[key] = { ready: false, reason: 'missingHandler' };
        assert(wire.peerV4.safeParse(blocked).success);
        assert.throws(() => wire.checkIntent(blocked, { query: start.command }), { code: 'UNSUPPORTED' });
        assert.throws(() => wire.checkedResult(blocked, intent, result), { code: 'UNSUPPORTED' });
        wire.checkIntent(blocked, { query: { action: 'start', capture: 'details', policy: 'relay' } });
      }
      const absent = structuredClone(peer);
      delete absent.networkInspector;
      assert.throws(() => wire.checkIntent(absent, { query: start.command }), { code: 'UNSUPPORTED' });
      if (extensions.length === 1 && extensions[0] === 'transport')
        assert.deepEqual(peer.capabilities, ['network']);
    });
  }

  test(platform + ' binds a private attempt to an exact callback and rejects timing substitutions', () => {
    const { open, confirm, complete, transport: data, hello, get, result, scope } = traceFixture(platform);
    assert(wire.matchesNativeAttempt(wire.nativeOpen.parse(open), wire.nativeConfirm.parse(confirm),
      wire.nativeComplete.parse(complete)));
    if (platform === 'ios') assert.equal(confirm.rid, 0);
    for (const change of [{ epoch: randomUUID() }, { captureId: randomUUID() }, { generation: 2 }, { attempt: 2 }, { rid: 11 }])
      assert(!wire.matchesNativeAttempt(open, confirm, { ...complete, ...change }));
    for (const rid of [-1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
      assert(!wire.nativeConfirm.safeParse({ ...confirm, rid }).success);
    assert(!wire.nativeComplete.safeParse({ ...complete, url: 'hidden' }).success);
    const tx = data.transactions[0]!;
    const metric = tx.metrics[0]!;
    const withMetric = (change: object) => ({ ...data, transactions: [{ ...tx, metrics: [{ ...metric, ...change }] }] });
    for (const change of [{ startMs: -1 }, { endMs: 0 }, { endMs: Infinity }, { endMs: NaN }, { from: 'unknown' },
      { clock: platform === 'ios' ? 'elapsedNanos' : 'transactionDates' }, { quality: 'measured' }, { unit: 'bytes' }])
      assert(!transport.safeParse(withMetric(change)).success);
    assert(!transport.safeParse({ ...data, transactions: [tx,tx] }).success);
    assert(!transport.safeParse({ ...data, transactions: [{ ...tx, connectionOrdinals: [1] }] }).success);
    for (const side of ['request','response'] as const) {
      const peer = wire.peerV4.parse({ ...hello, connectionId: randomUUID() });
      const ready = peer.networkInspector!.extensions.transport!;
      assert(ready.ready);
      const name = side === 'request' ? 'requestBody' : 'responseBody';
      ready.measures.push(name);
      const counter = platform === 'android' ? name + 'End' :
        side === 'request' ? 'countOfRequestBodyBytesSent' : 'countOfResponseBodyBytesReceived';
      const bytes = { name, source: metric.source, state: 'ready', quality: 'measured', unit: 'bytes', counter, bytes: 0 };
      const section = { ...data, transactions: [{ ...tx, metrics: [bytes] }] };
      const input = { ...result, sections: { transport: section } };
      const intent = { query: get.command, expected: scope };
      wire.checkedResult(peer, intent, input);
      peer.policy.networkInspector.routes[0]![side].pointers = [];
      for (const state of ['denied','notRequested'])
        assert.throws(() => wire.checkedResult(peer, intent, { ...input, row: { ...result.row, [side]: {state} } }),
          { code: 'BAD_RESPONSE' });
    }
  });
}

test('only the complete press → handler → send path is direct', () => {
  const { correlation: g, press, start } = traceFixture('ios');
  assert.equal(directAction(correlation.parse(g)), press.ticket.actionId);
  assert(wire.requestV4.safeParse({ ...start, command: press }).success);
  assert(!wire.requestV4.safeParse({ ...start, command: { ...press, op: 'fill', value: '' } }).success);
  const ambiguous = { ...g, nodes: g.nodes.slice(1), edges: g.edges.slice(1),
    gaps: [{ fromKind: 'action', toKind: 'handler', reason: 'ambiguous' }] };
  assert.equal(directAction(correlation.parse(ambiguous)), undefined);
  for (const change of [
    { nodes: [...g.nodes, g.nodes[0]] }, { nodes: g.nodes.map(n => n.kind === 'action' ? { ...n, source: 'fill' } : n) },
    { edges: g.edges.slice(1) }, { edges: g.edges.filter(e => e.from !== 2) }, { observedThroughMs: 42 },
    { edges: [...g.edges, { from: 5, to: 7, level: 'direct', basis: 'sameXhrAttempt' }] },
    { edges: g.edges.map(e => e.from === 5 ? { ...e, level: 'direct', basis: 'pressTicket' } : e) },
    { edges: g.edges.map(e => e.from === 1 ? { ...e, basis: 'sameClock' } : e) },
    { edges: [...g.edges, g.edges[0]] }, { gaps: [{ fromKind: 'action', toKind: 'handler', reason: 'ambiguous' }] },
  ]) assert(!correlation.safeParse({ ...g, ...change }).success);
});

test('v4 cannot be activated by an empty, duplicate, ambiguous or unknown permission', () => {
  const { hello } = traceFixture('android');
  const policy = hello.policy.networkInspector;
  const route = policy.routes[0]!;
  for (const extensions of [undefined, [], ['unknown'], ['transport','transport']]) {
    assert(!networkPolicyV4.safeParse({ ...policy, routes: [{ ...route, extensions }] }).success);
    if (extensions) assert(!networkStartV4.safeParse({ capture: 'details', policy: 'relay', extensions }).success);
  }
  assert(!networkPolicyV4.safeParse({ ...policy, routes: [route,{ ...route, path: '/tasks/:id' }] }).success);
  assert(!wire.helloV4.safeParse({ ...hello, platform: 'ios' }).success);
  assert(!wire.helloV4.safeParse({ ...hello, capabilities: ['network'] }).success);
});
