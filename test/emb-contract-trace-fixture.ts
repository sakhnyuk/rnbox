import { randomUUID } from 'node:crypto';
import { type Correlation, type NetworkExtension, type Transport } from '@rnbox/client';
import { type HelloV4, type ConfigV4, type InspectorRequestV4, type InspectorResultV4,
  type NativeOpen, type NativeConfirm, type NativeComplete } from '@rnbox/client/embedded';
import { networkFixture } from './emb-contract-network-fixture.js';

// Synthetic source for all four producers. Credentials are generated for each local test.
export function traceFixture(platform: 'android' | 'ios', extensions: NetworkExtension[] = ['correlation','transport'],
  projectRoot = '/example') {
  const { config: old, hello: base, ready } = networkFixture(platform, projectRoot);
  const android = platform === 'android';
  const correlate = extensions.includes('correlation'), measure = extensions.includes('transport');
  const policy: HelloV4['policy'] = {
    testData: false, capabilities: correlate ? ['network','inspect','press','fill','react'] : ['network'],
    networkInspector: { name: 'relay', routes: base.policy.networkInspector.routes.map(r => ({ ...r, extensions })) },
  };
  const config: ConfigV4 = { ...old, version: 4, installation: { ...old.installation, policy } };
  const hello: HelloV4 = { ...base, version: 4, capabilities: policy.capabilities, policy,
    networkInspector: { ...base.networkInspector!, extensions: {
      ...(correlate && { correlation: { ready: true, sources: ['fabric','xhr','react'],
        measures: ['press','handler','send','loadend','commit'] } }),
      ...(measure && { transport: { ready: true, sources: [android ? 'okhttp' : 'urlSession'],
        measures: android ? ['waitForHeaders','bodyRead'] : ['waitForResponse','response'] } }),
    } },
  };
  const scope = { captureId: randomUUID(), generation: 1 };
  const actionId = randomUUID();
  const ticket = { ...scope, actionId, nonce: randomUUID(), remainingMs: 1000 };
  const press = { op: 'press', ticket, ref: { runtime: hello.runtime, root: randomUUID(), element: randomUUID(), testID: 'save' } };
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
  const key = { ...scope, epoch: randomUUID(), attempt: 1 };
  const open: NativeOpen = { ...key, routeIndex: 0, remainingMs: 5000 };
  const confirm: NativeConfirm = { ...key, rid: android ? 7 : 0 };
  const complete: NativeComplete = { ...confirm, section: transport };
  const header = { ...scope, op: 'networkInspector' as const };
  const start: InspectorRequestV4 = { id: randomUUID(), timeoutMs: 3000, command: {
    ...header, action: 'start', capture: 'details', policy: 'relay', extensions,
  } };
  const get: InspectorRequestV4 = { id: randomUUID(), timeoutMs: 3000, command: {
    ...header, action: 'get', rowId: ready.id, selection: { include: ['timing', ...extensions] },
  } };
  const result: InspectorResultV4 = { ...scope, action: 'get', row: ready, sections: {
    timing: { sendMs: 40, loadendMs: 52 }, ...(correlate && { correlation }), ...(measure && { transport }),
  } };
  const refusal = { id: start.id, ok: false, code: 'UNSUPPORTED', outcome: 'rejected' };
  return { config, hello, scope, press, correlation, transport, open, confirm, complete, start, get, result, refusal };
}
