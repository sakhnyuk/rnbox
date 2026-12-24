import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { correlation, directAction, networkStart, transport } from '@rnbox/client';
import { request, target } from '@rnbox/client/session';
import * as wire from '@rnbox/client/embedded';
import { traceFixture } from './emb-contract-trace-fixture.js';

for (const platform of ['android','ios'] as const) {
  for (const extensions of [['correlation'], ['transport'], ['correlation','transport']] as const) {
    test(platform + ' explicit ' + extensions.join('+') + ' requires a matching live declaration', () => {
      const { hello, start, get, result, traceId } = traceFixture(platform, [...extensions]);
      const reply = { action: 'start', traceId, generation: 1, cursor: 0, dropped: 0 };
      assert.deepEqual(wire.checkedResult(hello, start, reply, traceId), reply);
      assert.throws(() => wire.checkedResult(hello, start, reply, randomUUID()), { code: 'BAD_RESPONSE' });
      assert.deepEqual(wire.checkedResult(hello, get, result, randomUUID()), result);
      assert.throws(() => wire.checkedResult(hello, get, { ...result, generation: 2 }, randomUUID()));
      for (const key of extensions) {
        const blocked = structuredClone(hello);
        blocked.networkInspector!.extensions![key] = { ready: false, reason: 'missingHandler' };
        assert(target.safeParse(blocked).success);
        assert.throws(() => wire.checkIntent(blocked, start), { code: 'UNSUPPORTED' });
        assert.throws(() => wire.checkedResult(blocked, get, result, randomUUID()), { code: 'UNSUPPORTED' });
      }
    });
  }

  test(platform + ' binds a private attempt to an exact callback and rejects timing substitutions', () => {
    const { open, confirm, complete, transport: data, hello, get, result } = traceFixture(platform);
    assert(wire.matchesNativeAttempt(wire.nativeOpen.parse(open), wire.nativeConfirm.parse(confirm),
      wire.nativeComplete.parse(complete)));
    if (platform === 'ios') assert.equal(confirm.rid, 0);
    for (const change of [{ traceId: randomUUID() }, { attempt: 2 }, { rid: 11 }])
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
      const peer = structuredClone(hello);
      const ready = peer.networkInspector!.extensions!.transport!;
      assert(ready.ready);
      const name = side === 'request' ? 'requestBody' : 'responseBody';
      ready.measures.push(name);
      const counter = platform === 'android' ? name + 'End' :
        side === 'request' ? 'countOfRequestBodyBytesSent' : 'countOfResponseBodyBytesReceived';
      const bytes = { name, source: metric.source, state: 'ready', quality: 'measured', unit: 'bytes', counter, bytes: 0 };
      const section = { ...data, transactions: [{ ...tx, metrics: [bytes] }] };
      const input = { ...result, sections: { transport: section } };
      const intent = { ...get, selection: { include: ['transport' as const] } };
      wire.checkedResult(peer, intent, input, randomUUID());
      ready.measures.pop();
      assert.throws(() => wire.checkedResult(peer, intent, input, randomUUID()), { code: 'BAD_RESPONSE' });
    }
  });
}

test('only the complete press → handler → send path is direct', () => {
  const { correlation: g, press, hello } = traceFixture('ios');
  assert.equal(directAction(correlation.parse(g)), press.ticket.actionId);
  const start = { version: 7, type: 'request', id: randomUUID(), binding: hello.binding, timeoutMs: 1000 };
  assert(request.safeParse({ ...start, command: press }).success);
  assert(!request.safeParse({ ...start, command: { ...press, op: 'fill', value: '' } }).success);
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

test('tracing requires a nonempty set of known extensions', () => {
  for (const extensions of [[], ['unknown'], ['transport','transport']])
    assert(!networkStart.safeParse({ extensions }).success);
});

test('an exchange has one timestamp per boundary and one sample per measured phase', () => {
  for (const platform of ['android','ios'] as const) {
    const { transport: data, correlation: g, hello } = traceFixture(platform);
    const tx = data.transactions[0]!;
    const [wait,body] = tx.metrics;
    const valid = (...metrics: object[]) => transport.safeParse({ ...data, transactions: [{ ...tx, metrics }] }).success;
    assert(valid(body!,wait!));
    assert(!valid(wait!,wait!,body!));
    assert(!valid({ ...wait, startMs: 15, endMs: 30 },body!));
    if (platform === 'ios') assert(!valid(wait!, { ...body, startMs: 9 }));
    const bad = structuredClone(g);
    bad.nodes[3]!.ms = 2;
    assert(!correlation.safeParse(bad).success);
    const noReact = structuredClone(hello);
    noReact.capabilities = noReact.capabilities.filter(c => c !== 'react');
    const ready = noReact.networkInspector!.extensions!.correlation!;
    assert(ready.ready);
    ready.sources = ['fabric','xhr'];
    ready.measures = ['press','send','handler'];
    assert(!target.safeParse(noReact).success);
  }
});
