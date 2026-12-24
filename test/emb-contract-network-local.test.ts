import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';

const load = createRequire(import.meta.url);
const local = load(resolve('packages/client/dist/network-local.js')) as typeof import('../packages/client/dist/network-local.js');
const { maskUrl, maskJson, maskHeader, maskHeaders } = load(resolve('packages/client/dist/network-mask.js')) as
  typeof import('../packages/client/dist/network-mask.js');

test('ordinary remote endpoints remain distinguishable without exposing parameters', () => {
  for (const [raw, expected] of [
    ['https://api.shop.example:8443/v2/orders/723/items?coupon=canary#private',
      'https://api.shop.example:8443/v2/orders/:redacted/items'],
    ['https://reader:canary@weather.example/forecast/daily/Oslo', 'https://weather.example/forecast/daily/:redacted'],
    ['http://10.0.2.2:4317/login/gamma?hint=canary', 'http://10.0.2.2:4317/login/:redacted'],
    ['https://cdn.example.org/products/ab%40canary.net/images', 'https://cdn.example.org/products/:redacted/images'],
    ['https://api.museum.co.uk/photos/0042', 'https://api.museum.co.uk/photos/:redacted'],
  ]) {
    assert.equal(maskUrl(raw), expected);
    assert.equal(maskUrl(expected), expected);
  }
});

test('request data is projected before storage even when a secret has an ordinary key', () => {
  const body = maskJson(JSON.stringify({ items: [{ title: 'Bearer canary', id: 4927, enabled: false }],
    important: true, pin: '0000', accessToken: 'canary', 'canary-key': { approved: true } }));
  assert.equal(body.state, 'ready');
  assert.doesNotMatch(JSON.stringify(body), /4927|canary|0000|pin|accessToken|approved/);
  assert.deepEqual(body.shape.slice(0, 6), [
    { depth: 0, kind: 'object' }, { depth: 1, name: 'items', kind: 'array' },
    { depth: 2, kind: 'object' }, { depth: 3, name: 'title', kind: 'string' },
    { depth: 3, kind: 'redacted' }, { depth: 3, name: 'enabled', kind: 'boolean', value: false },
  ]);
  assert.deepEqual(body.shape[6], { depth: 1, name: 'important', kind: 'boolean', value: true });
  assert(local.maskedBody.safeParse(body).success);
});

const { networkClient } = load(resolve('packages/client/dist/network-local-client.js')) as
  typeof import('../packages/client/dist/network-local-client.js');
const peer = {
  platform: 'android' as const,
  capabilities: ['network', 'inspect', 'press', 'react'], bundleRevision: randomUUID(),
  networkSources: local.networkSources.parse({ xhr: 'ready', fetch: 'ready' }),
  networkInspector: local.networkReadiness.parse({
    fields: ['request', 'response', 'timing', 'headers', 'initiator'],
    extensions: {
      correlation: { ready: true, sources: ['xhr', 'fabric'], measures: ['send', 'handler', 'press'] },
      transport: { ready: true, sources: ['okhttp'], measures: ['bodyRead'] },
    },
  }),
};
const log = { source: 'mixed', generation: 1, pendingRequests: 0, dropped: 0, requests: [] };
const meta = {
  id: 1, method: 'PATCH', state: 'done', ms: 40, durationMs: 12, status: 200,
  via: 'fetch', delegated: true, url: 'https://api.store.example/v1/orders/:redacted',
  request: maskJson('{"enabled":true}'), response: maskJson('{"result":{"ok":true}}'),
  revision: peer.bundleRevision, source: { file: 'services/client.ts', line: 28, column: 5 },
  frames: [{ file: 'screens/Checkout.tsx', line: 12, column: 9 }],
};
const row = local.networkRow.parse({
  id: 1, startSeq: 1, seq: 2, source: 'fetch', delegated: true, method: 'PATCH', state: 'done', ms: 40,
  durationMs: 12, status: 200, url: meta.url, request: { state: 'ready' }, response: { state: 'ready' },
});
const get = { op: 'networkInspector', action: 'get', generation: 1, rowId: 1, selection: {} } as const;
const details = { action: 'get', generation: 1, row, sections: {
  headers: { request: maskHeaders('Content-Type: application/json'), response: maskHeaders('X-Region: east') },
  initiator: { source: meta.source, frames: meta.frames, revision: meta.revision },
  request: meta.request, response: meta.response, timing: { sendMs: 40, loadendMs: 52 },
} };
const id = randomUUID();

test('isolated API accepts the five automatic Metro vectors without a capture or access profile', () => {
  local.networkReadiness.parse({ fields: ['timing'] });
  local.networkStart.parse({ extensions: ['transport'] });
  local.sessionNetworkResult.parse(log);
  local.inspectorCommand.parse({ op: 'networkInspector', action: 'list', mode: 'head', after: 0, limit: 1 });
  local.nativeOpen.parse({ traceId: id, attempt: 1, remainingMs: 1000 });
  assert.equal(local.networkReadiness.safeParse({ ...peer.networkInspector, policy: 'old' }).success, false);
  assert.equal(local.networkStart.safeParse({ capture: 'details', policy: 'old' }).success, false);
  assert.equal(local.inspectorCommand.safeParse({ ...get, owner: id }).success, false);
  assert.equal(local.networkSelection.safeParse({ section: 'request', select: '/value' }).success, false);
});

test('dynamic path and host labels, query, fragment, user info and opaque input are withheld', () => {
  const host = 'https://service.example';
  for (const segment of ['abc', '73', 'A1d339-wwQ3q8c2z', 'a%2Fb', 'john@example.com', randomUUID(), '..']) {
    assert.equal(maskUrl(host + '/users/' + segment), host + '/users/:redacted');
  }
  assert.equal(maskUrl('https://customer747.api.shop.example/tasks'), 'https://redacted.api.shop.example/tasks');
  for (const bad of ['file:///private/path', 'https://a:1234@', 'https://ops.example:99999/login',
    'https://a1Z52hf5df.example/data', 'https://password.example/orders', 'https://api.example/\nusers',
    'https://user%40login.example/', 'https://service.token/', 'https://boaqclzunfsx.example/',
    'https://example.org/' + 'x'.repeat(8192)]) assert.equal(maskUrl(bad), undefined);
  for (const url of [meta.url + '?pin=1234', host + '/users/bob', host + '/orders#here', 'https://a:b@host.test/login']) {
    assert(!local.networkRow.safeParse({ ...row, url }).success);
  }
});

test('malformed and oversized bodies, hidden fields and forged projections stay out of output', () => {
  assert.equal(maskJson('{"text":"invalid"').state, 'invalid');
  assert.equal(maskJson('"' + '\u00fc'.repeat(32768) + '"').state, 'tooLarge');
  assert.equal(maskJson('['.repeat(17) + ']'.repeat(17)).state, 'tooLarge');
  assert.equal(maskJson(JSON.stringify(Array(1024).fill(false))).state, 'tooLarge');
  assert.equal(maskJson({ get title() { return assert.fail('must not read the getter'); } }).state, 'unsupported');
  const sensitive = maskJson('{"password":{"enabled":true},"__proto__":1,"authorization":"hidden","flags":[true]}');
  assert.doesNotMatch(JSON.stringify(sensitive), /enabled|password|__proto__|authorization|hidden/);
  for (const leaf of [
    { kind: 'boolean', name: 'privateNote', value: true }, { kind: 'string', name: 'text', value: 'Bearer hidden' },
    { kind: 'string', name: 'title', value: true }, { kind: 'number', name: 'orderId', value: 123 },
    { kind: 'redacted', name: 'token' }, { kind: 'string', name: 'accessToken' },
  ]) assert(!local.maskedShape.safeParse([{ depth: 0, kind: 'object' }, { ...leaf, depth: 1 }]).success);
  assert(!local.maskedShape.safeParse([{ depth: 0, kind: 'array' },
    { depth: 1, name: 'enabled', kind: 'boolean', value: true }]).success);
});

test('startup log covers both public sources and enforces the actual caller revision', () => {
  assert.deepEqual(local.checkedNetworkLog(peer, log), log);
  const mixed = { ...log, requests: [meta, { ...meta, via: 'xhr', delegated: undefined, id: 2 }] };
  const result = local.checkedNetworkLog(peer, mixed);
  assert.deepEqual(result, mixed);
  assert.notEqual(result.requests[0], meta);
  for (const change of [{ revision: randomUUID() }, { url: meta.url + '?hidden' }, { via: 'xhr' },
    { method: 'arbitrary' }, { headers: { cookie: 'hidden' } }, { actionId: id }, { request: { state: 'ready' } }]) {
    assert.throws(() => local.checkedNetworkLog(peer, { ...log, requests: [{ ...meta, ...change }] }), { code: 'BAD_RESPONSE' });
  }
  const limited = { ...peer, networkSources: { xhr: 'missing', fetch: 'ready' } as const,
    networkInspector: { fields: peer.networkInspector.fields } };
  const fetch = { ...log, source: 'fetch', requests: [meta] };
  assert.throws(() => local.checkedNetworkLog(limited, fetch), { code: 'BAD_RESPONSE' });
  local.checkedNetworkLog(limited, { ...fetch, requests: [{ ...meta, delegated: undefined }] });
});

test('automatic get returns masked bodies and source without opening a trace', () => {
  assert.deepEqual(local.checkedResult(peer, get, details, id), details);
  for (const sections of [
    { headers: { request: 'Bearer value' } }, { query: [] }, { request: { body: [] } },
    { initiator: { ...details.sections.initiator, revision: randomUUID() } },
    { timing: { sendMs: 35, loadendMs: 52 } }, { transport: { state: 'pending', dropped: 0 } },
  ]) assert.throws(() => local.checkedResult(peer, get, { ...details, sections: { ...details.sections, ...sections } }, id),
    { code: 'BAD_RESPONSE' });
  assert.throws(() => local.checkedResult(peer, get, { ...details, sections: {} }, id), { code: 'BAD_RESPONSE' });
  assert.throws(() => local.checkedResult(peer, get, { ...details, generation: 2 }, id), { code: 'BAD_RESPONSE' });
});

test('support requires live sources, press capability and the corresponding native platform', () => {
  assert(local.validNetworkSupport(peer));
  for (const change of [{ platform: 'ios' as const }, { capabilities: ['network', 'react'] },
    { networkSources: { xhr: 'unavailable', fetch: 'ready' } as const }]) {
    assert(!local.validNetworkSupport({ ...peer, ...change }));
    assert.throws(() => local.checkIntent({ ...peer, ...change }, get), { code: 'UNSUPPORTED' });
  }
  const retired = { state: 'denied', reason: 'policy', dropped: 0 };
  assert(!local.extensionReadiness.safeParse({ transport: { ready: false, reason: 'policy' } }).success);
  assert(!local.nativeComplete.safeParse({ traceId: id, attempt: 1, rid: 0, section: retired }).success);
  assert(!local.networkSections.safeParse({ correlation: retired }).success);
});

test('log rejects an oversized aggregate of individually bounded body shapes', () => {
  const request = maskJson(JSON.stringify(Array(900).fill('x')));
  assert.equal(request.state, 'ready');
  const requests = Array.from({ length: 50 }, (_, i) => ({ ...meta, id: i + 1, request }));
  assert.throws(() => local.checkedNetworkLog(peer, { ...log, requests }), { code: 'BAD_RESPONSE' });
});

test('only proven XHR delegation permits an XHR correlation graph on a fetch row', () => {
  const q = local.inspectorCommand.parse({ ...get, selection: { include: ['correlation'] } });
  const graph = {
    state: 'partial', reason: 'contextLost', dropped: 0, clock: 'jsPerformance', observedThroughMs: 40,
    nodes: [{ id: 1, kind: 'send', source: 'xhr', ms: 40 }], edges: [],
    gaps: [{ fromKind: 'handler', toKind: 'send', reason: 'missingHandler' }],
  };
  const result = { ...details, sections: { correlation: graph } };
  local.checkedResult(peer, q, result, id);
  local.checkedResult(peer, q, { ...result, row: { ...row, source: 'xhr', delegated: undefined } }, id);
  for (const patch of [{ delegated: undefined }, { ms: 35 }])
    assert.throws(() => local.checkedResult(peer, q, { ...result, row: { ...row, ...patch } }, id), { code: 'BAD_RESPONSE' });
});

test('trace ID comes from start, transport uses exact trace, attempt and request IDs only', () => {
  const start = local.inspectorCommand.parse({ op: 'networkInspector', action: 'start', extensions: ['transport'] });
  const result = { action: 'start', traceId: id, cursor: 31, generation: 2, dropped: 1 };
  local.checkedResult(peer, start, result, id);
  assert.throws(() => local.checkedResult(peer, start, result, randomUUID()), { code: 'BAD_RESPONSE', outcome: 'unknown' });
  const key = { traceId: id, attempt: 12 };
  const open = local.nativeOpen.parse({ ...key, remainingMs: 4000 });
  const confirm = local.nativeConfirm.parse({ ...key, rid: 0 });
  const done = local.nativeComplete.parse({ ...confirm, section: { state: 'unavailable', reason: 'timeout', dropped: 0 } });
  assert(local.matchesNativeAttempt(open, confirm, done));
  for (const change of [{ traceId: randomUUID() }, { attempt: 11 }, { rid: 1 }])
    assert(!local.matchesNativeAttempt(open, confirm, { ...done, ...change }));
  assert(!local.nativeOpen.safeParse({ ...open, routeIndex: 2 }).success);
  assert(!local.nativeRevoke.safeParse({ ...key, url: meta.url }).success);
});

test('list, get, start and clear share a history while SDK bindings reject stale references before send', async () => {
  const binding = { runtime: randomUUID(), targetId: randomUUID(), connectionId: randomUUID() };
  const commands: string[] = [];
  const net = networkClient(async (input, left, signal, pin) => {
    pin(binding);
    assert(left() > 0 && !signal?.aborted);
    const q = local.inspectorCommand.parse(input);
    commands.push(q.action);
    const result = q.action === 'get' ? details :
      q.action === 'list' ? { action: 'list', mode: q.mode, generation: 1, rows: [row], next: 2, through: 2,
        hasMore: false, lost: 0, dropped: 0, evicted: 0 } :
      q.action === 'start' ? { action: 'start', traceId: id, generation: 1, cursor: 2, dropped: 0 } :
      q.action === 'stop' ? { action: 'stop', traceId: id, generation: 1, stopped: true } :
      { action: 'clear', generation: 2, cleared: true };
    return local.checkedResult(peer, q, result, id);
  }, new AbortController().signal);
  const page = await net.list();
  const ref = page.rows[0]!.ref;
  const trace = await net.start({ extensions: ['correlation'] });
  await net.stop(trace.id);
  assert.deepEqual((await net.get(ref)).sections, details.sections);
  binding.connectionId = randomUUID();
  await assert.rejects(net.get(ref), { code: 'STALE_TARGET' });
  await assert.rejects(net.list({ since: page.cursor }), { code: 'STALE_TARGET' });
  await net.clear();
  assert.deepEqual(commands, ['list', 'start', 'stop', 'get', 'clear']);
});

test('a bypass fetch reports unavailable timing and cannot claim an XHR attempt', () => {
  const query = local.inspectorCommand.parse({ ...get, selection: { include: ['transport'] } });
  const bypass = { ...row, delegated: undefined };
  const unavailable = { state: 'unavailable', reason: 'notApplicable', dropped: 0 };
  const result = { ...details, row: bypass, sections: { transport: unavailable } };
  local.checkedResult(peer, query, result, id);
  const pending = { state: 'pending', dropped: 0 };
  assert.throws(() => local.checkedResult(peer, query, { ...result, sections: { transport: pending } }, id),
    { code: 'BAD_RESPONSE' });
  assert(!local.nativeComplete.safeParse({ traceId: id, rid: 1, attempt: 1, section: pending }).success);
});

test('an automatic watch retains its snapshot boundary, rejects loss and never retries writes', async () => {
  const binding = { runtime: randomUUID(), targetId: randomUUID(), connectionId: randomUUID() };
  let calls = 0, lost = 0;
  const net = networkClient(async (q, _left, _signal, pin) => {
    pin(binding);
    calls++;
    if (q.action === 'start') throw new Error('lost acknowledgement');
    assert.equal(q.action, 'list');
    const snapshot = q.mode === 'snapshot';
    assert.equal(q.after, snapshot ? 0 : 2);
    assert.equal(q.generation, snapshot ? undefined : 1);
    const through = snapshot ? 2 : 4;
    return local.checkedResult(peer, q, { action: 'list', mode: q.mode, generation: 1,
      rows: snapshot ? [row] : [{ ...row, id: 2, startSeq: 3, seq: 4 }],
      next: through, through, hasMore: false, lost, dropped: 0, evicted: 0 }, id);
  }, new AbortController().signal);
  const page = await net.list();
  for await (const change of net.watch({ since: page.cursor })) {
    assert.notEqual(change.row.ref, page.rows[0]!.ref);
    break;
  }
  lost = 1;
  await assert.rejects(net.wait({ since: page.cursor }), { code: 'EVENTS_LOST' });
  await assert.rejects(net.start({ extensions: ['transport'] }), /lost acknowledgement/);
  assert.equal(calls, 4);
});

test('unconfigured application routes and service names stay distinct', () => {
  const host = 'https://fulfilment.dispatch.example:8040';
  for (const route of ['catalog/stock', 'catalog/pricing', 'invitations/accept', 'warehouse/shipments',
    'freight/next-departure', 'shipping/spinner', 'author/isPinned', 'wizards/issueBadge']) {
    const endpoint = host + '/v1/' + route;
    assert.equal(maskUrl(endpoint + '?login=hidden#here'), endpoint);
  }
});

test('ordinary scalar values and custom fields survive nested JSON and wire checks', () => {
  const obj = { status: 'failed', stockCount: 9, quantity: 12, warehouse: { zone: 'A' }, success: false,
    shipping: 'next day', spinner: false, isPinned: true, author: 'Editor',
    batchWeight: 12.75, crateSizes: [1, 3, 8], nextDeparture: { berthLabel: 'north' },
    isOutOfStock: false, isEligibleForExpressShipping: true };
  const result = maskJson(JSON.stringify(obj));
  assert.equal(result.state, 'ready');
  assert(local.maskedBody.safeParse(result).success);
  assert.deepEqual(result.shape.filter(n => n.value !== undefined).map(n => [n.depth, n.name, n.value]), [
    [1, 'status', 'failed'], [1, 'stockCount', 9], [1, 'quantity', 12], [2, 'zone', 'A'], [1, 'success', false],
    [1, 'shipping', 'next day'], [1, 'spinner', false], [1, 'isPinned', true], [1, 'author', 'Editor'],
    [1, 'batchWeight', 12.75], [2, undefined, 1], [2, undefined, 3], [2, undefined, 8], [2, 'berthLabel', 'north'],
    [1, 'isOutOfStock', false], [1, 'isEligibleForExpressShipping', true],
  ]);
});

const { AppError } = load(resolve('packages/client/dist/app.js')) as typeof import('../packages/client/dist/app.js');

test('polls retry rejected session contention on the same cursor and never retry writes', async () => {
  const binding = { runtime: randomUUID(), targetId: randomUUID(), connectionId: randomUUID() };
  const seen: string[] = [];
  const net = networkClient(async (q, _left, _signal, pin) => {
    pin(binding);
    seen.push(q.action);
    if (q.action !== 'list' || seen.length === 1) throw new AppError('SESSION_BUSY');
    if (seen.length === 3) throw new AppError('BUSY');
    assert.equal(q.after, 0);
    const head = q.mode === 'head';
    return local.checkedResult(peer, q, { action: 'list', mode: q.mode, generation: 1, rows: head ? [] : [row],
      next: head ? 0 : 2, through: head ? 0 : 2, hasMore: false, lost: 0, dropped: 0, evicted: 0 }, id);
  }, new AbortController().signal);
  assert.equal((await net.wait({ timeoutMs: 2000 })).status, 200);
  await assert.rejects(net.start({ extensions: ['correlation'] }), { code: 'SESSION_BUSY' });
  await assert.rejects(net.stop(), { code: 'SESSION_BUSY' });
  await assert.rejects(net.clear(), { code: 'SESSION_BUSY' });
  assert.deepEqual(seen, ['list', 'list', 'list', 'list', 'start', 'stop', 'clear']);
});

test('sensitive context suppresses nested credentials and identifiers regardless of scalar type or order', () => {
  for (const field of ['credentials', 'privateKey', 'auth', 'authCode', 'signIn', 'sessionCookie',
    'access_token', 'password', 'passcode', 'passPhrase', 'clientSecret', 'otp', 'apiKey', 'pinCode',
    'secureTextEntry', 'billing.pin', 'card_number', 'verificationCode', 'X-CSRF-Token', 'userId', 'orderID',
    'device_id', 'ids', 'accountId', 'requestUUID', 'shippingAddressId', 'resetCode', 'customerID']) {
    const body = maskJson(JSON.stringify({ shipment: [{ [field]: { zone: 'xy', quantity: 13, success: true } }] }));
    assert.equal(body.state, 'ready');
    assert.deepEqual(body.shape.slice(3), [{ depth: 3, kind: 'redacted' }], field);
    assert(!local.maskedShape.safeParse([{ depth: 0, kind: 'object' },
      { depth: 1, kind: 'number', name: field, value: 13 }]).success, field);
  }
  for (const pair of [{ value: 'xy', name: 'password' }, { key: 'authorization', value: 'xy' },
    { type: 'PIN', data: { zone: 'xy' } }, ['Set-Cookie', 'xy']]) {
    const result = maskJson(JSON.stringify({ fields: [pair] }));
    assert.doesNotMatch(JSON.stringify(result), /xy/);
    assert(local.maskedBody.safeParse(result).success);
  }
});

test('unrelated keys cannot carry recognizable credentials, encoded values or opaque identifiers', () => {
  for (const value of ['Bearer xy', 'Basic eHk=', 'accessToken: xy', 'password=xy', 'PIN: 67',
    'contact@example.com', 'https://example.com/secret?key=xy', 'YWJjZGVm', 'ZXhhbXBsZQ==',
    'v%61lue', '8b706cefa4cd812ef5aa', 'aB7_Rt39Nw8eK0s2H9wQ', 'zptqjxvkwmrf', 'wQ7r_l6-Px43o9k',
    'eyJhYmMiOiJhIn0.c2FtcGxl.c2lnbmF0dXJl', randomUUID(), '123456', 'line\nbreak', 'x'.repeat(97), 1234567890]) {
    const body = maskJson(JSON.stringify({ freight: value }));
    assert.equal(body.state, 'ready');
    assert.equal(body.shape[1]!.value, undefined, String(value));
    assert(!local.maskedShape.safeParse([{ depth: 0, kind: 'object' },
      { depth: 1, kind: typeof value, name: 'freight', value }]).success);
    assert(local.maskedBody.safeParse(body).success);
  }
});

test('sensitive route context survives repeated separators and encoded markers', () => {
  const host = 'https://shipping.example';
  for (const path of ['auth/xy', 'password-reset/xy', 'token//xy', 'credentials/xy', 'accessToken/xy',
    '%70in/xy', 'session%2Freset/xy', 'recover/xy', 'p%2569n/xy', 'login/name/xy']) {
    const masked = maskUrl(host + '/' + path);
    assert(masked && !masked.includes('xy'));
    assert.equal(maskUrl(masked), masked);
    assert(!local.networkRow.safeParse({ ...row, url: host + '/' + path }).success);
  }
});

test('request and response header pairs retain useful custom metadata with bounded wire validation', () => {
  const headers = {
    request: maskHeaders('Accept: application/json\r\nX-Freight-Zone: north\r\nAuthorization: Bearer xy\r\nCookie: a=xy'),
    response: maskHeaders('Content-Type: application/json; charset=utf-8\nSet-Cookie: a=xy\nCache-Control: max-age=60\n' +
      'X-Warehouse: riverside\nX-Request-ID: 17\nContent-Length: 8192\nX-Server-Note: Bearer xy'),
  };
  assert.deepEqual(headers, {
    request: [{ name: 'accept', value: 'application/json' }, { name: 'x-freight-zone', value: 'north' }],
    response: [{ name: 'content-type', value: 'application/json' }, { name: 'cache-control', value: 'max-age=60' },
      { name: 'x-warehouse', value: 'riverside' }, { name: 'content-length', value: '8192' }],
  });
  local.checkedNetworkLog(peer, { ...log, requests: [{ ...meta, headers }] });
  assert.deepEqual(maskHeader('X-Freight-Zone', 'north'), headers.request[1]);
  assert.equal(maskHeader('X-Region', 'west\r\nX-Forged: data'), undefined);
  assert.equal(maskHeader('X-Region', { toString() { assert.fail('unexpected coercion'); } }), undefined);
  assert.throws(() => local.checkedNetworkLog({ ...peer, networkInspector: { fields: ['request'] } },
    { ...log, requests: [{ ...meta, headers }] }), { code: 'BAD_RESPONSE' });
  local.checkedResult(peer, get, { ...details, sections: { ...details.sections, headers } }, id);
  assert.equal(maskHeaders('X-Dock: west\n'.repeat(100)).length, local.networkLimits.headers);
  assert.equal(maskHeaders('X-Dock: west\n'.repeat(2000)).length, 0);
  for (const [name, value] of [['x-auth', 'xy'], ['cookie', 'xy'], ['set-cookie', 'xy'], ['proxy-authorization', 'xy'],
    ['x-api-key', 'xy'], ['x-pin', '11'], ['x-freight', 'Bearer xy'], ['content-type', 'text/plain; boundary=xy'],
    ['x-freight', 'a8D5W2xfJlvqB0'], ['x-freight', 'x'.repeat(161)], ['location', 'https://example.com/xy'],
    ['x-warehouse', 'xy\nInjected: a']]) {
    const forged = { request: [{ name, value }] };
    assert(!local.networkHeaders.safeParse(forged).success, name);
    assert.throws(() => local.checkedNetworkLog(peer, { ...log, requests: [{ ...meta, headers: forged }] }),
      { code: 'BAD_RESPONSE' });
    assert.throws(() => local.checkedResult(peer, get, { ...details, sections: { ...details.sections, headers: forged } }, id),
      { code: 'BAD_RESPONSE' });
  }
  assert(!local.networkHeaders.safeParse({ response: Array(33).fill(headers.response[0]) }).success);
});

test('rejected get retries with its original scope and unknown outcomes return immediately', async () => {
  const binding = { runtime: randomUUID(), targetId: randomUUID(), connectionId: randomUUID() };
  let calls = 0;
  const net = networkClient(async (q, _left, _signal, pin) => {
    pin(binding);
    calls++;
    if (calls === 1) throw new AppError('SESSION_BUSY');
    if (q.action === 'list') return local.checkedResult(peer, q, { action: 'list', mode: q.mode, generation: 1,
      rows: [row], next: 2, through: 2, hasMore: false, lost: 0, dropped: 0, evicted: 0 }, id);
    if (calls === 3) throw new AppError('SESSION_BUSY');
    if (calls > 4) throw new AppError('SESSION_BUSY', 'unknown');
    return local.checkedResult(peer, q, details, id);
  }, new AbortController().signal);
  const ref = (await net.list()).rows[0]!.ref;
  assert.equal((await net.get(ref)).status, 200);
  await assert.rejects(net.get(ref, { timeoutMs: 300 }), { code: 'SESSION_BUSY', outcome: 'unknown' });
  assert.equal(calls, 5);
});

test('masking counts unpaired surrogates and distinguishes escaped JSON content from structure', () => {
  const text = '"' + '\ud800'.repeat(21844) + '  "';
  assert.equal(Buffer.byteLength(text), 65536);
  assert.equal(maskJson(text).state, 'ready');
  assert.equal(maskJson(text + ' ').state, 'tooLarge');
  const body = maskJson(String.raw`{"field":"\"[[[[[[[[[[[[[[[[[[[[","pass\u0077ord":{"count":7},"ok":true}`);
  assert.equal(body.state, 'ready');
  assert.doesNotMatch(JSON.stringify(body), /password|count/);
  assert.equal(body.shape.at(-1)?.value, true);
  for (const suffix of ['?q=ok&token=hidden', '?q=ok;pin=hidden', '?q=ok%26secret=hidden'])
    assert.equal(maskUrl('https://shop.example/items' + suffix), 'https://shop.example/items');
});

test('the app and SDK accept measured zero bytes and reject retired or fabricated evidence', () => {
  const wire = load(resolve('src/devtools/network-trace-wire.cjs'));
  for (const platform of ['ios', 'android']) {
    const app = wire(platform);
    const source = platform === 'ios' ? 'urlSession' : 'okhttp';
    const counter = platform === 'ios' ? 'countOfResponseBodyBytesReceived' : 'responseBodyEnd';
    const metric = { name: 'responseBody', source, state: 'ready', quality: 'measured', unit: 'bytes', counter, bytes: 0 };
    const section = (value: object) => ({ state: 'ready', dropped: 0, connections: [], transactions: [{
      ordinal: 1, kind: 'initial', basis: 'firstExchange', outcome: 'completed', protocol: 'unknown',
      reuse: 'unknown', cache: 'unknown', connectionOrdinals: [], metrics: [value],
    }] });
    function check(value: object, expected: boolean) {
      assert.equal(local.transport.safeParse(value).success, expected);
      assert.equal(app.transport(value), expected);
    }
    check(section(metric), true);
    check(section({ ...metric, counter: 'invented' }), false);
    check(section({ name: metric.name, source, state: 'unavailable', reason: 'policy' }), false);
    check({ state: 'unavailable', reason: 'ambiguous', dropped: 0 }, true);
    check({ state: 'denied', reason: 'policy', dropped: 0 }, false);
  }
});

test('retired reasons are invalid on individual correlation gaps and temporal edges', () => {
  const graph = {
    state: 'partial', reason: 'contextLost', clock: 'jsPerformance', dropped: 0, observedThroughMs: 10,
    nodes: [{ id: 1, kind: 'send', source: 'xhr', ms: 4 },
      { id: 2, kind: 'commit', source: 'react', ms: 10, commitSeq: 8 }],
    edges: [{ from: 1, to: 2, level: 'temporal', basis: 'sameClock', reason: 'contextLost' }],
    gaps: [{ fromKind: 'send', toKind: 'loadend', reason: 'notObserved' }],
  };
  assert(local.correlation.safeParse(graph).success);
  for (const key of ['edges', 'gaps'] as const)
    assert(!local.correlation.safeParse({ ...graph, [key]: [{ ...graph[key][0], reason: 'policy' }] }).success);
});
