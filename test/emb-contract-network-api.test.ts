import assert from 'node:assert/strict';
import test from 'node:test';
import * as wire from '@rnbox/client/embedded';
import * as legacy from '@rnbox/client/protocol';
import {
  networkPolicy, networkRoute, networkResponseRoute, networkStart, networkSelection, type AppClient, type ConnectedAppClient,
} from '@rnbox/client';
import { networkFixture, networkTarget, policyVectors, relayPolicy, routeVectors } from './emb-contract-network-fixture.js';

test('inspector requires v3, an installed network profile and live readiness', () => {
  const { config, hello, exchanges } = networkFixture();
  assert(wire.configV3.safeParse(config).success);
  assert(wire.helloV3.safeParse(hello).success);
  const v2 = { ...hello, version: 2, policy: { testData: false, capabilities: ['network'] } };
  assert(!wire.hello.safeParse(v2).success);
  const { networkInspector: _readiness, ...metadata } = v2;
  assert(!wire.supportsInspector(wire.hello.parse(metadata)));
  assert(!wire.helloV3.safeParse({ ...metadata, version: 3 }).success);
  assert(wire.requestV3.safeParse({ ...exchanges.start.request, command: { op: 'network', mode: 'read' } }).success);
  assert(!wire.requestV3.safeParse({ ...exchanges.start.request, command: { op: 'network', mode: 'details' } }).success);
  assert(!wire.config.safeParse({ ...config, version: 2 }).success);
  assert(!legacy.hello.safeParse(hello).success);
  assert(!wire.request.safeParse(exchanges.start.request).success);
  assert(!legacy.request.safeParse(exchanges.start.request).success);
  const { networkInspector, ...without } = hello;
  assert(wire.helloV3.safeParse(without).success);
  assert(!wire.supportsInspector(without));
  assert(wire.supportsInspector(hello));
  assert(!wire.helloV3.safeParse({ ...hello, capabilities: [] }).success);
  assert(!wire.helloV3.safeParse({ ...hello, policy: { ...hello.policy, capabilities: [] } }).success);
  assert(!wire.helloV3.safeParse({ ...hello, networkInspector: { ...networkInspector, policy: 'other' } }).success);
});

test('strict commands, correlated responses and fixed failures', () => {
  const { exchanges, refusal } = networkFixture();
  for (const { request, response } of Object.values(exchanges)) {
    assert(wire.requestV3.safeParse(request).success);
    const { command } = request;
    assert(!wire.requestV3.safeParse({ ...request, command: { ...command, raw: true } }).success);
    assert(wire.validInspectorResponse(request, response));
    assert(!wire.validInspectorResponse(request, { ...response, result: { ...response.result, raw: true } }));
    assert(!wire.validInspectorResponse(request, { ...response, result: { ...response.result, generation: 0 } }));
    assert(wire.validInspectorResponse(request, { ...refusal, id: request.id }));
    assert(!wire.validInspectorResponse(request, { ...refusal, id: request.id, code: 'marker' }));
  }
  assert(!wire.validInspectorResponse(exchanges.start.request, exchanges.stop.response));
  assert(!wire.validInspectorResponse(exchanges.start.request, {
    ...exchanges.stop.response, id: exchanges.start.request.id,
  }));
  assert(wire.validInspectorResponse(exchanges.start.request, { ...refusal, code: 'TIMEOUT', outcome: 'unknown' }));
  assert(!wire.validInspectorResponse(exchanges.get.request, {
    ...refusal, id: exchanges.get.request.id, code: 'TIMEOUT', outcome: 'unknown',
  }));
});

test('notRequested permits headers but no size or projected values in either direction', () => {
  const { ready, exchanges: { get: { request, response } } } = networkFixture();
  for (const side of ['request', 'response'] as const) {
    const headers = { request: [], response: [], [side]: [{ name: 'content-type', value: 'application/json' }] };
    const valid = (body: object, info = {}) => wire.validInspectorResponse(request, {
      ...response, result: { ...response.result, row: { ...ready, [side]: { state: 'notRequested', ...info } },
        sections: { headers, [side]: body } },
    });
    assert(valid({ body: [], preview: [] }));
    assert(!valid({}, { size: { method: 'blob', bytes: 0 } }));
    assert(!valid({}, { truncated: true }));
    for (const key of ['body', 'preview']) assert(!valid({ [key]: [{ pointer: '/important', value: false }] }));
  }
});

test('both platforms reject ambiguous profiles and require the same rule on final URL', () => {
  for (const platform of ['ios', 'android'] as const) {
    for (const { allowed, policy } of policyVectors(platform))
      assert.equal(networkPolicy.safeParse(policy).success, allowed);
    for (const { allowed, method, policy, url, finalUrl } of routeVectors(platform)) {
      assert.equal(!!networkResponseRoute(policy, method, url, finalUrl), allowed, url);
    }
    const policy = relayPolicy(platform);
    const route = policy.routes[0]!;
    const url = route.origin + route.path;
    assert.equal(networkRoute(policy, 'PATCH', url), route);
    assert.equal(networkResponseRoute(policy, 'PATCH', url, undefined), undefined);
    const wildcard = { ...route, path: '/tasks/:id' };
    assert(!networkPolicy.safeParse({ ...policy, routes: [route, wildcard] }).success);
    assert(!networkPolicy.safeParse({ ...policy, routes: [wildcard, route] }).success);
    assert(networkPolicy.safeParse({ ...policy, routes: [route, { ...wildcard, methods: ['GET'] }] }).success);
    const root = { ...policy, routes: [{ ...route, path: '/:id' }] };
    assert.equal(networkRoute(root, 'PATCH', route.origin + '/'), undefined);
  }
});

test('bounded and unambiguous profile inputs, no secret names or dangerous pointers', () => {
  const policy = relayPolicy();
  const route = policy.routes[0]!;
  const accepts = (change: object) =>
    networkPolicy.safeParse({ ...policy, routes: [{ ...route, ...change }] }).success;
  for (const origin of [
    'https://*.example.com', 'http://a:p@x.test', 'https://a.test/', 'https://a.test:443',
    'https://a.test?key=value', 'https://a.test#x', 'file://example', 'http://127.1',
  ]) assert(!accepts({ origin }));
  for (const path of ['', '/x/..', '/tasks/*', '/x//y', '/x/%2F', '/:id(.*)', 'x']) assert(!accepts({ path }));
  assert(accepts({ path: '/', query: ['page'], request: { headers: [], pointers: ['/a~1b/~0/0'] } }));
  for (const name of ['authorization', 'Proxy_Authorization', 'cookie', 'set-cookie', 'accessToken', 'api-key',
    'x-csrf-token', 'password', 'clientSecret', '__proto__', 'constructor', 'prototype', 'toJSON']) {
    assert(!accepts({ query: [name] }));
    assert(!accepts({ request: { headers: [name.toLowerCase()], pointers: [] } }));
    assert(!accepts({ response: { headers: [], pointers: ['/ok/' + name] } }));
  }
  for (const pointer of ['', '/', '/x/~2', '/x//y', '/a'.repeat(17)])
    assert(!accepts({ request: { headers: [], pointers: [pointer] } }));
  assert(!accepts({ query: ['a', 'a'] }));
  assert(!accepts({ methods: [] }));
  assert(!accepts({ methods: ['PATCH', 'PATCH'] }));
  assert(!networkStart.safeParse({ capture: 'details', policy: 'relay', durationMs: 300001 }).success);
  assert(!networkStart.safeParse({ capture: 'details', policy: 'relay', routes: [] }).success);
  assert(!networkStart.safeParse({ capture: 'raw', policy: 'relay' }).success);
});

test('snapshot pages advance by startSeq, changes by seq, without switching windows', () => {
  const { exchanges } = networkFixture();
  const { changes, changesNext, snapshot, snapshotNext, head } = exchanges;
  for (const { request, response } of [changes, changesNext, snapshot, snapshotNext, head]) {
    const result = response.result;
    assert(result.action === 'list');
    for (const delta of [
      { next: -1 }, { hasMore: !result.hasMore }, { generation: result.generation + 1 },
      { captureId: request.id }, { mode: 'invalid' },
    ]) assert(!wire.validInspectorResponse(request, { ...response, result: { ...result, ...delta } }));
    if (result.rows.length === 2)
      assert(!wire.validInspectorResponse(request, { ...response, result: { ...result, rows: result.rows.toReversed() } }));
  }
  const result = changesNext.response.result;
  assert(!wire.validInspectorResponse(changesNext.request, {
    ...changesNext.response, result: { ...result, through: 4, next: 4 },
  }));
  assert(!wire.validInspectorResponse(changes.request, {
    ...changes.response, result: { ...changes.response.result, next: 0, rows: [] },
  }));
});

test('get checks row, selected pointer, strict sections and escaped frame budget', () => {
  const { exchanges: { get, select } } = networkFixture();
  const { request, response } = select;
  const { result } = response;
  assert(result.action === 'get');
  for (const sections of [
    { response: { body: [{ pointer: '/id', value: 101 }] } },
    { response: { body: [{ pointer: '/error', value: { hidden: true } }] } },
    { request: { preview: [] } }, { timing: { sendMs: 1 } }, { query: [] },
  ]) assert(!wire.validInspectorResponse(request, { ...response, result: { ...result, sections } }));
  assert(!wire.validInspectorResponse(request, { ...response, result: { ...result, row: { ...result.row, id: 2 } } }));
  assert(get.request.command.action === 'get');
  assert(!wire.validInspectorResponse({
    ...get.request, command: { ...get.request.command, selection: {} },
  }, get.response));
  const big = Array.from({ length: 12 }, () => ({ name: 'accept', value: '\u0001'.repeat(4096) }));
  const oversized = { ...get.response, result: {
    ...get.response.result, sections: { headers: { request: big, response: [] } },
  } };
  assert(wire.inspectorResponse.safeParse(oversized).success);
  assert(!wire.validInspectorResponse(get.request, oversized));
  assert(!networkSelection.safeParse({ select: '/important' }).success);
  assert(!networkSelection.safeParse({ section: 'request', select: '/important', include: ['headers'] }).success);
});

test('typed target exposes all methods while legacy AppClient stays structurally compatible', async () => {
  const target: Pick<ConnectedAppClient, 'networkInspector' | 'close' | 'status'> = networkTarget();
  const old: Pick<AppClient, 'status' | 'close'> = { status: target.status, close: target.close };
  assert((await old.status()).networkInspector);
  const net = target.networkInspector;
  const capture = await net.start({ capture: 'details', policy: 'relay' });
  const { cursor } = await net.list({ method: 'PATCH', url: '/tasks/101' });
  const row = await net.wait({ since: cursor, status: '4xx', failed: true, timeoutMs: 5000 });
  assert.equal(row.status, 422);
  const details = await net.get(row.ref, { include: ['request', 'response', 'headers', 'timing', 'initiator'] });
  assert.equal(details.sections.request?.body?.[0]?.value, 'false');
  const selected = await net.get(row.ref, { section: 'response', select: '/error' });
  assert.deepEqual(selected.sections, { response: { body: [{ pointer: '/error', value: 'invalid' }] } });
  assert.equal((await net.get(row.ref)).sections.request?.body, undefined);
  const changes = [];  for await (const change of net.watch({ since: capture.cursor })) changes.push(change);
  assert.equal(changes[0]?.row.ref, row.ref);
  assert.equal((await net.waterfall()).rows[0]?.ref, row.ref);
  await net.stop(capture.id);
  await net.clear({ details: true });
  await target.close();
});

test('method grants, query ambiguity and duplicate snapshot identities fail closed', () => {
  const profile = relayPolicy();
  const route = profile.routes[0]!;
  for (const method of ['OTHER', 'TRACE', 'MYSTERY'])
    assert(!networkPolicy.safeParse({ ...profile, routes: [{ ...route, methods: [method] }] }).success);
  assert(!networkRoute(profile, 'PATCH', route.origin + route.path + '?x=1;y=2'));
  const { request, response } = networkFixture().exchanges.snapshot;
  const r = response.result;
  assert(r.action === 'list');
  const rows = r.rows.map(row => ({ ...row, id: 1 }));
  assert(!wire.validInspectorResponse(request, { ...response, result: { ...r, rows } }));
});
