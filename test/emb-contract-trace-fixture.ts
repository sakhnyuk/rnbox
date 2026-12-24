import { randomUUID } from 'node:crypto';
import { type Correlation, type NetworkExtension, type Transport } from '@rnbox/client';
import type { InspectorCommand, InspectorResult, NativeOpen, NativeConfirm, NativeComplete } from '@rnbox/client/embedded';
import { target } from '@rnbox/client/session';

export function traceFixture(platform: 'android' | 'ios', extensions: NetworkExtension[] = ['correlation','transport']) {
  const android = platform === 'android';
  const correlate = extensions.includes('correlation'), measure = extensions.includes('transport');
  const binding = { projectId: 'a'.repeat(64), targetId: randomUUID(), runtime: randomUUID(), connectionId: randomUUID() };
  const hello = target.parse({ type: 'ready', version: 7, platform, appId: 'example', binding,
    capabilities: ['network','inspect','press','fill','react'], missing: ['profile','owners','logs','errors'], unavailable: [],
    networkSources: { xhr: 'ready', fetch: 'missing' },
    networkInspector: { fields: ['timing'], extensions: {
      ...(correlate && { correlation: { ready: true, sources: ['fabric','xhr','react'],
        measures: ['press','handler','send','loadend','commit'] } }),
      ...(measure && { transport: { ready: true, sources: [android ? 'okhttp' : 'urlSession'],
        measures: android ? ['waitForHeaders','bodyRead'] : ['waitForResponse','response'] } }),
    } },
  });
  const traceId = randomUUID();
  const actionId = randomUUID();
  const ticket = { traceId, actionId, nonce: randomUUID(), remainingMs: 1000 };
  const press = { op: 'press', ticket, ref: { runtime: binding.runtime, root: randomUUID(), element: randomUUID(), testID: 'save' } };
  const correlation: Correlation = {
    state: 'partial', reason: 'contextLost', dropped: 0, clock: 'jsPerformance', observedThroughMs: 60,
    nodes: [
      { id: 1, kind: 'action', source: 'press', actionId, ms: 38 },
      { id: 2, kind: 'handler', source: 'fabric', ms: 39 },
      { id: 3, kind: 'send', source: 'xhr', ms: 40 },
      { id: 4, kind: 'commit', source: 'react', commitSeq: 7, ms: 43 },
      { id: 5, kind: 'loadend', source: 'xhr', ms: 52 },
      { id: 6, kind: 'commit', source: 'react', commitSeq: 8, ms: 55 },
    ],
    edges: [
      { from: 1, to: 2, level: 'direct', basis: 'pressTicket' },
      { from: 2, to: 3, level: 'direct', basis: 'synchronousHandler' },
      { from: 3, to: 5, level: 'direct', basis: 'sameXhrAttempt' },
      { from: 5, to: 6, level: 'temporal', basis: 'sameClock', reason: 'contextLost' },
    ],
    gaps: [{ fromKind: 'loadend', toKind: 'dispatch', reason: 'contextLost' }],
  };
  const interval = { state: 'ready', unit: 'ms', source: android ? 'okhttp' : 'urlSession',
    clock: android ? 'elapsedNanos' : 'transactionDates' } as const;
  const transport: Transport = { state: 'ready', dropped: 0, connections: [], transactions: [{
    ordinal: 1, kind: 'initial', basis: 'firstExchange', outcome: 'completed', protocol: 'http1',
    reuse: 'reused', cache: 'unknown', connectionOrdinals: [], metrics: [
      { ...interval, name: android ? 'waitForHeaders' : 'waitForResponse', quality: 'proxy',
        from: android ? 'requestBodyEnd' : 'requestEndDate', to: android ? 'responseHeadersStart' : 'responseStartDate',
        startMs: 1, endMs: 8 },
      { ...interval, name: android ? 'bodyRead' : 'response', quality: 'measured',
        from: android ? 'responseBodyStart' : 'responseStartDate', to: android ? 'responseBodyEnd' : 'responseEndDate',
        startMs: android ? 9 : 8, endMs: 11 },
    ],
  }] };
  const key = { traceId, attempt: 1 };
  const open: NativeOpen = { ...key, remainingMs: 5000 };
  const confirm: NativeConfirm = { ...key, rid: android ? 7 : 0 };
  const complete: NativeComplete = { ...confirm, section: transport };
  const start: InspectorCommand = { op: 'networkInspector', action: 'start', extensions };
  const get: InspectorCommand = { op: 'networkInspector', action: 'get', generation: 1,
    rowId: 1, selection: { include: ['timing', ...extensions] } };
  const result: InspectorResult = { generation: 1, action: 'get', row: {
    id: 1, seq: 2, startSeq: 1, source: 'xhr', method: 'PATCH', state: 'done', ms: 40, durationMs: 12,
    status: 200, url: 'https://example.com/items', request: { state: 'empty' }, response: { state: 'empty' },
  }, sections: {
    timing: { sendMs: 40, loadendMs: 52 }, ...(correlate && { correlation }), ...(measure && { transport }),
  } };
  return { hello, press, correlation, transport, open, confirm, complete, start, get, result, traceId };
}
