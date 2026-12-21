import { randomBytes, randomUUID } from 'node:crypto';
import {
  type ConnectedAppClient, type NetworkInspector, type NetworkPolicy, type NetworkSummary,
  networkLimits,
} from '@rnbox/client';
import type {
  Config, Hello, InspectorCommand, InspectorRequest, InspectorResponse, InspectorResult,
} from '@rnbox/client/embedded';

type Platform = Hello['platform'];
export function relayPolicy(platform: Platform = 'ios'): NetworkPolicy {
  const origin = platform === 'ios' ? 'http://127.0.0.1:4317' : 'http://10.0.2.2:4317';
  return {
    name: 'relay', routes: [{
      origin, methods: ['PATCH'], path: '/tasks/101', query: [],
      request: { headers: ['content-type'], pointers: ['/important'] },
      response: { headers: ['content-type'], pointers: ['/id', '/important', '/error'] },
    }],
  };
}

export function routeVectors(platform: Platform = 'ios') {
  const policy = relayPolicy(platform);
  const route = policy.routes[0]!;
  const { origin, path } = route;
  const url = origin + path;
  const parameter = { ...route, path: '/tasks/:id' };
  const template = { ...policy, routes: [parameter] };
  const ambiguous = { ...policy, routes: [route, parameter] };
  const other = 'https://other.invalid';
  const both = { ...policy, routes: [route, { ...route, origin: other }] };
  const vector = (allowed: boolean, input: string, final: string, profile = policy, method = 'PATCH') =>
    ({ allowed, url: input, finalUrl: final, policy: profile, method });
  return [
    vector(false, url + '?a=1;a=2', url), vector(false, url, url + '?a=?;a=2'),
    vector(true, url + '?a=%3B', url), vector(true, url, url), vector(true, url + '?a=1&a=2', url),
    vector(true, origin + '/tasks/202', origin + '/tasks/202', template),
    vector(false, url, url, ambiguous), vector(false, url, '', policy),
    vector(false, url, other + path), vector(false, url, other + path, both),
    vector(false, other + path, url), vector(false, url, url, policy, 'GET'),
    vector(false, url, origin + '/tasks/102'), vector(false, url, url + '#fragment'),
    vector(false, url.replace('://', '://user@'), url),
    ...['/tasks/', '/tasks//101', '/tasks/../101', '/tasks/%2e%2e', '/tasks/%31', '/tasks/a%2fb',
        '/tasks/a%252fb', '/tasks/101/notes', '/tasks/a\\b'].map(s => vector(false, origin + s, url, template)),
  ];
}

// Portable vectors for the installer and Hermes validator. Never put Node imports in the bundle.
export function policyVectors(platform: Platform = 'ios') {
  const policy = relayPolicy(platform);
  const route = policy.routes[0]!;
  const wildcard = { ...route, path: '/tasks/:id' };
  const vector = (allowed: boolean, ...routes: NetworkPolicy['routes']) =>
    ({ allowed, policy: { ...policy, routes } });
  return [
    vector(false, { ...route, methods: ['OTHER'] }), vector(false, { ...route, methods: ['TRACE'] }),
    vector(true, { ...route, path: '/' }), vector(true, route), vector(true, wildcard), vector(true, route, { ...wildcard, methods: ['GET'] }),
    vector(false, route, wildcard), vector(false, wildcard, route),
    vector(false, { ...route, origin: 'https://*.example.com' }),
    vector(false, { ...route, path: '/tasks/%2e%2e' }),
    vector(false, { ...route, query: ['access_token'] }),
    vector(false, { ...route, request: { headers: ['authorization'], pointers: [] } }),
    vector(false, { ...route, response: { headers: [], pointers: ['/data/__proto__/id'] } }),
  ];
}

type Row = Extract<InspectorResult, { action: 'get' }>['row'];
export function networkFixture(platform: Platform = 'ios', projectRoot = '/example') {
  const profile = relayPolicy(platform);
  const config: Config & { installation: { policy: { networkInspector: NetworkPolicy } } } = {
    version: 5,
    installation: {
      version: 5, projectRoot, installationId: randomUUID(), platform,
      policy: { testData: false, capabilities: ['network'], networkInspector: profile },
    },
    connection: { port: 4318, token: randomBytes(32).toString('hex'), serverToken: randomBytes(32).toString('hex') },
  };
  const hello: Hello & { policy: typeof config.installation.policy } = {
    version: 5, platform, installationId: config.installation.installationId, runtime: randomUUID(),
    policy: config.installation.policy, capabilities: ['network'], unavailable: [],
    networkInspector: { policy: profile.name, fields: ['request', 'response', 'headers', 'initiator', 'timing'] },
  };
  const scope = { captureId: randomUUID(), generation: 1 };
  const base = { ...scope, op: 'networkInspector' as const };
  const pending: Row = {
    id: 1, startSeq: 1, seq: 1, method: 'PATCH', state: 'pending', ms: 40, source: 'xhr',
    url: profile.routes[0]!.origin + '/tasks/101',
    request: { state: 'ready', size: { bytes: 21, method: 'utf8' } }, response: { state: 'pending' },
  };
  const finished: Row = { ...pending, state: 'done', seq: 2, durationMs: 12, status: 422 };
  const ready: Row = { ...finished, seq: 3, response: { state: 'ready', size: { bytes: 19, method: 'blob' } } };
  const retry: Row = { ...ready, id: 2, startSeq: 4, seq: 5, ms: 80, status: 503 };
  const saved: Row = { ...ready, id: 3, startSeq: 6, seq: 7, ms: 110, status: 200 };
  const counters = { lost: 0, evicted: 0, dropped: 0 };
  const exchange = (command: InspectorCommand, result: InspectorResult) => {
    const id = randomUUID();
    return {
      request: { id, timeoutMs: 5000, command } satisfies InspectorRequest,
      response: { id, ok: true, result } satisfies InspectorResponse,
    };
  };
  function list(mode: 'snapshot' | 'changes' | 'head', after: number, rows: Row[], next: number,
    through: number, continuation = false, loss = counters) {
    const action = 'list' as const;
    return exchange(
      { ...base, action, mode, after, limit: 2, ...(continuation && { through }) },
      { ...scope, action, mode, active: true, rows, next, through, hasMore: next < through, ...loss },
    );
  }
  const get = (row: Row, important: boolean | string) => exchange(
    { ...base, action: 'get', rowId: row.id, selection: { include: ['request', 'response', 'headers', 'timing', 'initiator'] } },
    { ...scope, action: 'get', row, sections: {
      request: { body: [{ pointer: '/important', value: important }] },
      response: { body: row.status === 200 ? [{ pointer: '/id', value: 101 }, { pointer: '/important', value: false }]
        : [{ pointer: '/error', value: 'invalid' }] },
      headers: { request: [{ name: 'content-type', value: 'application/json' }], response: [] },
      timing: { sendMs: row.ms, loadendMs: row.ms + row.durationMs! },
      initiator: { source: { file: 'src/client.ts', line: 12, column: 3 }, reason: 'noMap' },
    } },
  );
  const exchanges = {
    start: exchange({ ...base, action: 'start', capture: 'details', policy: profile.name },
      { ...scope, action: 'start', cursor: 0 }),
    head: list('head', 0, [], 7, 7),
    snapshot: list('snapshot', 0, [ready, retry], 4, 7),
    snapshotNext: list('snapshot', 4, [saved], 7, 7, true),
    changes: list('changes', 0, [pending, finished], 2, 3),
    changesNext: list('changes', 2, [ready], 3, 3, true),
    loss: list('changes', 0, [saved], 7, 7, false, { lost: 6, evicted: 2, dropped: 0 }),
    get: get(ready, 'false'), saved: get(saved, false),
    preview: exchange({ ...base, action: 'get', rowId: 1, selection: {} },
      { ...scope, action: 'get', row: ready, sections: {
        request: { preview: [{ pointer: '/important', value: 'false' }] },
        response: { preview: [{ pointer: '/error', value: 'invalid' }] },
      } }),
    select: exchange({ ...base, action: 'get', rowId: 1, selection: { section: 'response', select: '/error' } },
      { ...scope, action: 'get', row: ready, sections: { response: { body: [{ pointer: '/error', value: 'invalid' }] } } }),
    stop: exchange({ ...base, action: 'stop' }, { ...scope, action: 'stop', stopped: true }),
    clear: exchange({ ...base, action: 'clear', details: true }, { ...scope, action: 'clear', cleared: true }),
  };
  const refusal = { id: exchanges.start.request.id, ok: false, code: 'UNSUPPORTED', outcome: 'rejected' } satisfies InspectorResponse;
  return { config, hello, exchanges, refusal, counters, ready };
}

// CLI tests may override individual methods without running a listener or reading a real binding.
export function networkTarget(overrides: Partial<NetworkInspector> = {}):
  Pick<ConnectedAppClient, 'status' | 'networkInspector' | 'close'> {
  const { hello, exchanges, counters, ready } = networkFixture();
  const { id: _local, startSeq: _start, seq: _seq, ...summary } = ready;
  const row: NetworkSummary = { ...summary, ref: randomUUID() };
  const cursor = randomUUID();
  const connectionId = randomUUID();
  const result = exchanges.get.response.result;
  const preview = exchanges.preview.response.result;
  if (result.action !== 'get' || preview.action !== 'get') throw new Error('Invalid fixture');
  return {
    async status() {
      return {
        connected: true, mode: 'embedded', platform: hello.platform, targetId: hello.installationId,
        runtime: hello.runtime, connectionId, testData: false, limitations: {},
        capabilities: { network: true, inspect: false, press: false, fill: false, react: false, owners: false,
          logs: false, errors: false, profile: false },
        networkInspector: { ...hello.networkInspector!, limits: networkLimits },
      };
    },
    networkInspector: {
      async start() { return { id: randomUUID(), cursor }; },
      async list() { return { rows: [row], cursor, hasMore: false, ...counters }; },
      async get(_ref, options = {}) {
        if ('select' in options) {
          const body = result.sections[options.section]?.body?.filter(field => field.pointer === options.select);
          return { ...row, sections: { [options.section]: { body } } };
        }
        const sections = options.include
          ? Object.fromEntries(options.include.map(key => [key, key in result.sections ? Reflect.get(result.sections, key) : undefined]))
          : preview.sections;
        return { ...row, sections };
      },
      async wait() { return { ...row, ...counters }; },
      async *watch() { yield { row, cursor, ...counters }; },
      async waterfall() { return { rows: [{ ...row, offsetMs: 0, overlaps: [] }], ...counters }; },
      async stop() { return { stopped: true }; },
      async clear() { return { cleared: true }; },
      ...overrides,
    },
    async close() {},
  };
}
