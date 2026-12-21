import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { hello as helloSchema, inspectorRequest, validInspectorResponse } from '@rnbox/client/embedded';
import { networkFixture } from './emb-contract-network-fixture.js';
import { fixture } from './emb-setup-fixture.js';

const load = createRequire(import.meta.url);
const script = readFileSync('experiments/embedded/probe.js', 'utf8');
const names = ['metro', 'runtime', 'events', 'babel', 'devtools', 'network-policy', 'network-body',
  'network-history', 'network-stack', 'network-wire', 'network-inspector'];

async function model(t: TestContext, platform: 'ios' | 'android' = 'ios', mismatch = false, withMap = false,
  headersOnly: boolean | 'request' | 'response' = false) {
  const { root, file, read } = fixture(t);
  const { config, hello, exchanges } = networkFixture(platform, root);
  const { policy } = config.installation;
  const rule = policy.networkInspector.routes[0]!;
  rule.query = ['q'];
  rule.request.headers.push('x-test');
  rule.request.pointers.push('/items/0/value');
  if (headersOnly === true || headersOnly === 'request') rule.request.pointers = [];
  if (headersOnly === true || headersOnly === 'response') rule.response.pointers = [];
  const url = rule.origin + rule.path;
  const dir = '.rnbox/embedded/';
  const transformer = 'node_modules/@react-native/metro-babel-transformer/index.js';
  file(transformer, 'exports.transform = args => args; exports.getCacheKey = () => "original";');
  for (const name of names) {
    file(dir + name + '.cjs', readFileSync(name === 'devtools' ? 'experiments/embedded/devtools.js' :
      'src/devtools/' + name + '.cjs', 'utf8'));
  }
  const scope = { version: 5, policy, platform, files: names };
  file(dir + 'worker.cjs', "module.exports = require('./metro.cjs').scoped(__filename," + JSON.stringify(scope) + ');');
  const worker = load(join(root, dir, 'worker.cjs'));
  const key = () => worker.getCacheKey({projectRoot: root});
  const prior = key();
  file(dir + 'network-body.cjs', read(dir + 'network-body.cjs') + '\n');
  assert.notEqual(key(), prior);
  const env = 'node_modules/react-native/src/setup-env.js';
  const transform = (os: string, dev: boolean) => worker.transform({filename: env, src: 'start();',
    options: {projectRoot: root, platform: os, dev}}).src;
  assert.equal(transform(platform, false), 'start();');
  assert.equal(transform(platform === 'ios' ? 'android' : 'ios', true), 'start();');
  const setup = transform(platform, true);
  const bridge = { ...structuredClone(config.installation), ...config.connection, version: 5, runtime: hello.runtime, capabilities: [] };
  if (mismatch) bridge.policy.networkInspector.name = 'different';
  const readers: Reader[] = [];
  class Blob {
    closed = false;
    get size() { if (this.closed) throw Error('PRIVATE'); return 39; }
  }
  class Reader {
    result = '';
    onload?: () => void;
    aborted = false;
    readAsText() { readers.push(this); }
    abort() { this.aborted = true; }
  }
  class XHR extends EventTarget {
    readyState = 0;
    status = 0;
    responseURL = url;
    responseType = 'text';
    mime = 'application/json';
    value: unknown = '{"id":101,"important":false,"notes":"PRIVATE"}';
    reads = 0;
    get response() { this.reads++; return this.value; }
    getResponseHeader(name: string) { assert.equal(name, 'content-type'); return this.mime; }
    getAllResponseHeaders() { return assert.fail(); }
    open(_method: string, _url: string) { this.readyState = 1; }
    setRequestHeader(_name: string, _value: string) {}
    send(_body: unknown) { this.readyState = 2; }
    finish(status = 200, event?: string) {
      this.status = status;
      if (event) this.dispatchEvent(new Event(event));
      this.dispatchEvent(new Event('loadend'));
    }
  }
  let socket!: Socket, clock = 1, serial = 0;
  const timers = new Map<number, { ms: number; fn: () => void }>();
  const frames: string[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    onclose!: () => void;
    onmessage!: (e: { data: string }) => Promise<void>;
    send(frame: string) {
      assert.doesNotMatch(frame, /PRIVATE|AUTH_MARK|COOKIE_MARK|IGNORED_MARK/);
      assert.ok(Buffer.byteLength(frame) + 1 <= 262144);
      frames.push(frame);
    }
    close() { this.readyState = 3; this.onclose(); }
  }
  const context = createContext({
    XMLHttpRequest: XHR, WebSocket: Socket, FileReader: Reader, Blob, start() {},
    setTimeout(fn: () => void, ms: number) { timers.set(++serial, { fn, ms }); return serial; },
    clearTimeout(key: number) { timers.delete(key); },
    performance: { now: () => clock },
    require() {
      const NativeModules = { RNBoxDevToolsBridge: bridge };
      return { NativeModules, default: NativeModules, Platform: { OS: platform } };
    },
  });
  const metro = 'http://127.0.0.1:8081/index.bundle?platform=' + platform;
  if (withMap) context.__RNBoxNetworkMap = {
    url: metro, files: ['src/Editor.tsx'], lines: {42: [[0,0,70,3]]},
  };
  function refresh(changes: 'added' | 'modified' | 'deleted' | 'none' = 'modified') {
    const delta = { added: [], modified: [], deleted: [], ...(changes === 'none' ? {} : { [changes]: [1] }) };
    const src = '(function() { const update = ' + JSON.stringify(delta) + '; function inject() {}\n  update.added.forEach(inject);\n  update.modified.forEach(inject); })();';
    const patch = worker.transform({ filename:'node_modules/metro-runtime/src/modules/HMRClient.js',
      src, options: {projectRoot:root, platform, dev:true}});
    runInContext(patch.src, context);
  }
  runInContext(setup, context);
  runInContext('(function(){' + script + '})();', context);
  async function raw(data: unknown) {
    const before = frames.length;
    await socket.onmessage({data: JSON.stringify(data)});
    assert.equal(frames.length, before + 1);
    return JSON.parse(frames.at(-1)!);
  }
  const handshake = async () => helloSchema.parse(await raw({version: 5, serverToken: bridge.serverToken}));
  const announced = await handshake();
  assert.equal(!!announced.networkInspector, !mismatch);
  const { captureId, generation } = exchanges.start.request.command;
  const scopeId = { op: 'networkInspector', captureId, generation };
  async function call(action: string, input: object = {}, failure?: string) {
    const request = inspectorRequest.parse({id: randomUUID(), timeoutMs: 500, command: {...scopeId, action, ...input}});
    const reply = await raw(request);
    assert.ok(validInspectorResponse(request, reply), JSON.stringify(reply).slice(0, 320));
    if (failure) assert.equal(reply.code, failure);
    else assert.ok(reply.ok, reply.code);
    return reply.result;
  }
  function send(destination = url, body: unknown = '{"important":"false","PRIVATE":1,"notes":"PRIVATE","items":[{"value":0},"PRIVATE"]}') {
    const xhr = new XHR();
    const fetch = context.__RNBoxDevTools.site(() => {
      xhr.open('PATCH', destination);
      xhr.setRequestHeader('Content-Type', 'application/json; charset=utf-8');
      xhr.setRequestHeader('Authorization', 'AUTH_MARK');
      xhr.setRequestHeader('Cookie', 'COOKIE_MARK');
      xhr.setRequestHeader('x-test', 'a');
      xhr.setRequestHeader('x-test', 'b');
      xhr.send(body);
    }, 'fetch', 'src/client.ts', 12, 3);
    fetch();
    return xhr;
  }
  const start = (input = {}, error?: string) => call('start', { capture: 'details', policy: 'relay', ...input }, error);
  const list = (input = {}, error?: string) => call('list', { mode: 'snapshot', after: 0, limit: 25, ...input }, error);
  const get = (rowId: number, selection = {}, error?: string) => call('get', {rowId, selection}, error);
  // Mutate copies in the producer realm so that a prototype mismatch does
  // not hide a failure in the field-level projection checks.
  const copy = runInContext('value => JSON.parse(JSON.stringify(value))', context);
  return { copy, handshake, start, send, url, list, get, call, raw, scopeId, readers, frames, timers, refresh, metro,
    bridge, context, Blob, socket, XHR, tick(ms: number) { clock += ms; } };
}

for (const os of ['ios', 'android'] as const) {
  test('scoped Metro → XHR → probe checks every serialized frame on ' + os, async t => {
    const m = await model(t, os);
    const idle = m.send();
    idle.finish();
    assert.equal(idle.reads, 0);
    await m.start({policy: 'other'}, 'SECURE');
    await m.start();
    await m.start({}, 'SESSION_BUSY');
    const a = m.send(m.url + '?q=a&q=b&other=IGNORED_MARK');
    a.responseType = 'blob';
    a.value = new m.Blob();
    const first = await m.list({mode: 'head'});
    assert.equal(first.through, 1);
    assert.deepEqual(first.rows, []);
    assert.equal((await m.get(1)).row.state, 'pending');
    await m.raw({id: randomUUID(), timeoutMs: 500, command: {op: 'network', mode: 'clear'}});
    m.tick(12);
    a.finish(422);
    assert.equal((await m.get(1)).row.response.state, 'pending');
    m.readers[0]!.result = '{"error":"invalid","hidden":"PRIVATE"}';
    m.readers[0]!.onload!();
    const page = await m.list({mode: 'changes', limit: 2});
    assert.deepEqual(page.rows.map((r: any) => r.state), ['pending', 'done']);
    assert.ok(page.hasMore);
    const next = await m.list({mode: 'changes', after: page.next, through: page.through});
    assert.equal(next.rows[0].response.state, 'ready');
    assert.equal(next.rows[0].startSeq, 1);
    const { row, sections } = await m.get(1, {include: ['request', 'response', 'headers', 'initiator', 'timing']});
    assert.equal(row.status, 422);
    assert.equal(row.durationMs, 12);
    assert.equal(row.url, m.url);
    assert.deepEqual(sections.query.map((q: any) => q.value), ['a','b']);
    assert.deepEqual(sections.request.body, [{pointer:'/important',value:'false'}, {pointer:'/items/0/value',value:0}]);
    assert.deepEqual(sections.response.body, [{pointer:'/error',value:'invalid'}]);
    assert.deepEqual(sections.headers.request.map((h: any) => h.value), ['application/json; charset=utf-8','a','b']);
    assert.equal(sections.headers.response[0].merged, true);
    assert.equal(sections.timing.loadendMs, 13);
    assert.deepEqual(sections.initiator, {source:{file:'src/client.ts',line:12,column:3},reason:'noMap'});
    assert.deepEqual((await m.get(1)).sections.request.preview, sections.request.body);
    const select = (select: string, error?: string) => m.get(1, {section: 'request', select}, error);
    assert.deepEqual((await select('/important')).sections, {request:{body:[{pointer:'/important',value:'false'}]}});
    await select('/notes', 'SECURE');
    await select('/absent', 'SECURE');
    const missing = await m.get(1, {section:'response', select:'/id'});
    assert.equal(missing.row.response.state, 'missing');
    assert.equal((await m.get(1)).row.response.state, 'ready');
    const b = m.send(m.url, '{"important":false}');
    const c = m.send();
    c.finish(503);
    b.finish();
    assert.equal((await m.get(2)).sections.request.preview[0].value, false);
    assert.deepEqual((await m.list()).rows.map((r: any) => r.status), [422,200,503]);
    await m.call('stop');
    await m.call('clear', {details:true});
    await m.get(1, {}, 'STALE_REF');
    assert.equal(m.timers.size, 1);
  });
}

test('mismatched profile, replaced handler and malformed commands stay disabled', async t => {
  const mismatch = await model(t, 'ios', true);
  await mismatch.start({}, 'UNSUPPORTED');
  const m = await model(t);
  await m.start();
  for (const command of [
    {action:'get',rowId:1,selection:{section:'request',select:'/constructor'}},
    {action:'get',rowId:1,selection:{include:['headers','headers']}},
    {action:'clear',details:false}, {action:'stop',unexpected:'PRIVATE'},
    {action:'list',mode:'head',after:1,limit:5}, {action:'list',mode:'snapshot',after:0,limit:26},
  ]) {
    const reply = await m.raw({id:randomUUID(),timeoutMs:5,command:{...m.scopeId,...command}});
    assert.equal(reply.code, 'INVALID_REQUEST');
  }
  const handlers = m.context.__RNBoxEmbeddedHandlers;
  const dispatch = handlers.dispatch;
  m.send().finish();
  let reads = 0;
  for (const inject of [
    () => ({ raw:'PRIVATE' }),
    () => ({ response:{preview:[{pointer:'/notes',value:'PRIVATE'}]} }),
    () => ({ response:{ get preview() { reads++; return 'PRIVATE'; } } }),
    () => ({ toJSON() { reads++; return 'PRIVATE'; } }),
  ]) {
    handlers.dispatch = (...args: unknown[]) => ({...dispatch(...args), sections:inject()});
    await m.get(1, {}, 'BAD_RESPONSE');
  }
  assert.equal(reads, 0);
  handlers.dispatch = dispatch;
  m.bridge.policy.networkInspector.name = 'changed';
  await m.list({}, 'UNSUPPORTED');
  m.bridge.policy.networkInspector.name = 'relay';
  await m.list({}, 'UNSUPPORTED');
});

test('disallowed address, redirect, transport error and absent MIME cannot trigger content reads', async t => {
  const m = await model(t);
  await m.start();
  const untrusted = m.send(m.url + '?q=ok;token=PRIVATE');
  untrusted.finish();
  const redirect = m.send();
  redirect.responseURL = 'https://other.invalid/PRIVATE';
  redirect.finish(307);
  const unknown = m.send();
  unknown.responseURL = '';
  unknown.finish();
  const bad = m.send();
  bad.mime = 'text/plain';
  bad.finish();
  const empty = m.send();
  empty.finish(204);
  const timeout = m.send();
  timeout.finish(0, 'timeout');
  const aborted = m.send();
  aborted.finish(0, 'abort');
  for (const xhr of [untrusted, redirect, unknown, bad, empty, timeout, aborted]) assert.equal(xhr.reads, 0);
  const result = await m.list();
  assert.deepEqual(result.rows.map((r: any) => r.response.state),
    ['denied','denied','denied','unsupported','empty','timeout','failed']);
  assert.equal(result.rows[0].url, undefined);
  assert.deepEqual((await m.get(1, {include:['headers','response','initiator']})).sections, {});
  await m.get(1, {section:'request', select:'/important'}, 'SECURE');
  const denied = await m.get(2, {section:'response', select:'/id'});
  assert.equal(denied.row.response.state, 'denied');
  assert.deepEqual(denied.sections, {});
  assert.deepEqual((await m.get(2, {include:['headers']})).sections.headers.response, []);
});

test('stop, clear, TTL and peer loss revoke pending readers and invalidate stale scopes', async t => {
  const m = await model(t);
  await m.start();
  const delayed = m.send();
  delayed.responseType = 'blob';
  delayed.value = new m.Blob();
  delayed.finish();
  const pending = m.send();
  const late = m.readers[0]!.onload!;
  const staleTimer = [...m.timers.values()].find(v => v.ms === 60000)!.fn;
  await m.call('stop', {captureId:randomUUID()}, 'STALE_REF');
  await m.list({generation:2}, 'STALE_CURSOR');
  await m.list({after:100}, 'STALE_CURSOR');
  await m.call('stop');
  assert.equal(m.readers[0]!.aborted, true);
  assert.equal((await m.get(1)).row.response.state, 'interrupted');
  assert.equal((await m.get(2)).row.state, 'interrupted');
  await m.call('clear', {details:true});
  const old = {...m.scopeId};
  m.scopeId.captureId = randomUUID();
  m.scopeId.generation++;
  await m.start({durationMs:25});
  m.send().finish();
  staleTimer();
  late();
  pending.finish();
  await m.call('get', {...old,rowId:1,selection:{}}, 'STALE_REF');
  assert.equal((await m.list()).rows.length, 1);
  assert.equal((await m.get(1)).row.status, 200);
  m.tick(26);
  assert.equal((await m.list()).active, false);
  const after = m.send();
  after.finish();
  assert.equal(after.reads, 0);
  m.tick(300000);
  await m.list({}, 'EXPIRED');
  assert.equal(m.timers.size, 1);
  m.scopeId.generation++;
  m.scopeId.captureId = randomUUID();
  await m.start();
  const r = m.send();
  r.responseType = 'blob';
  r.value = new m.Blob();
  r.finish();
  m.socket.close();
  assert.equal(m.readers.at(-1)!.aborted, true);
  assert.equal(m.timers.size, 1);
  [...m.timers.values()][0]!.fn();
  await m.handshake();
  await m.get(1, {}, 'STALE_REF');
  await m.start({generation:100,captureId:randomUUID()});
  const before = m.frames.length;
  await m.socket.onmessage({data:JSON.stringify({id:randomUUID(), command:{...m.scopeId,action:'stop'},timeoutMs:10})});
  assert.equal(m.frames.length, before);
});

test('read pages preserve gaps, real upper bounds, and fixed snapshot position', async t => {
  const m = await model(t);
  await m.start();
  for (let i = 0; i < 220; i++) m.send().finish();
  const first = await m.list();
  assert.equal(first.evicted, 120);
  assert.equal(first.lost, 120);
  assert.equal(first.rows[0].id, 121);
  assert.equal(first.rows.length, 25);
  await m.get(1, {}, 'EVICTED');
  const changes = await m.list({mode:'changes'});
  assert.equal(changes.lost, 40);
  assert.equal(changes.rows[0].seq, 41);
  m.send().finish();
  let page = first;
  while (page.hasMore) page = await m.list({after:page.next, through:first.through});
  assert.equal(page.rows.at(-1).id, 220);
  assert.equal(page.next, first.through);
  await m.call('clear',{details:true});
  assert.equal(m.timers.size, 1);
});

test('UTF-8 and escaped output budgets apply before WebSocket.send and to the whole retained history', async t => {
  const m = await model(t);
  await m.start();
  const value = 'é'.repeat(2048);
  const large = JSON.stringify({important:value});
  m.send(m.url, large).finish();
  assert.equal((await m.get(1)).row.request.truncated, true);
  assert.deepEqual((await m.get(1)).sections.request.preview, []);
  assert.equal((await m.get(1, {section:'request', select:'/important'})).sections.request.body[0].value, value);
  for (let i = 0; i < 12; i++) {
    const xhr = new m.XHR();
    xhr.open('PATCH', m.url);
    for (let h = 0; h < 64; h++) xhr.setRequestHeader('x-test', value);
    xhr.send(null);
    xhr.finish();
  }
  const snapshot = await m.list();
  assert.ok(snapshot.evicted > 0);
  await m.get(13, {include:['headers']}, 'TOO_LARGE');
  assert.equal((await m.get(13)).row.id, 13);
});

test('a new capture cannot inherit an open URL or headers, including across repeated cleanup', async t => {
  const m = await model(t);
  for (let i = 0; i < 10; i++) {
    const old = new m.XHR();
    old.open('PATCH', m.url);
    old.setRequestHeader('content-type', 'application/json');
    m.scopeId.captureId = randomUUID();
    m.scopeId.generation++;
    await m.start();
    old.send('{"important":"PRIVATE"}');
    old.finish();
    assert.equal(old.reads, 0);
    const xhr = m.send();
    xhr.responseType = 'blob';
    xhr.value = new m.Blob();
    xhr.finish();
    const late = m.readers.at(-1)!.onload!;
    await m.call('stop');
    await m.call('clear',{details:true});
    late();
    assert.equal(m.timers.size, 1);
    assert.ok(m.readers.every(r => r.aborted && !r.onload));
  }
});

test('closed blobs, non-JSON request bodies and unknown methods provide no unauthorized data', async t => {
  const m = await model(t);
  await m.start();
  const closed = m.send(m.url, { get size() { return assert.fail(); }, toJSON() { return assert.fail(); } });
  const blob = new m.Blob();
  blob.closed = true;
  closed.responseType = 'blob';
  closed.value = blob;
  closed.finish();
  const other = new m.XHR();
  other.open('TRACE', m.url);
  other.setRequestHeader('content-type', 'application/json');
  other.send('{"important":"PRIVATE"}');
  other.finish();
  const result = await m.list();
  assert.equal(result.rows[0].request.state, 'unsupported');
  assert.equal(result.rows[0].response.state, 'unavailable');
  assert.equal(result.rows[1].method, 'OTHER');
  assert.equal(result.rows[1].url, undefined);
  assert.equal(other.reads, 0);
  assert.equal(m.readers.length, 0);
});

test('Metro service traffic is separate, and an HMR delta invalidates coordinates before injection', async t => {
  const m = await model(t, 'ios', false, true);
  await m.start();
  m.send('http://127.0.0.1:8081/symbolicate').finish();
  assert.deepEqual((await m.list()).rows, []);
  m.refresh('none');
  m.context.Error = class { stack = 'Error: PRIVATE\n    at PRIVATE (' + m.metro + ':42:19)'; };
  m.send().finish();
  delete m.context.Error;
  const get = async (id: number) => (await m.get(id, {include:['initiator']})).sections.initiator;
  assert.deepEqual((await get(1)).frames, [{file:'src/Editor.tsx',line:70,column:4}]);
  const snapshot = m.context.__RNBoxNetworkMap;
  let id = 1;
  for (const change of ['added', 'modified', 'deleted'] as const) {
    m.context.__RNBoxNetworkMap = snapshot;
    m.refresh(change);
    m.send().finish();
    assert.deepEqual(await get(++id), {source:{file:'src/client.ts',line:12,column:3},reason:'staleMap'});
  }
});

test('a permitted content-type header cannot leak arbitrary multipart boundaries or secret parameters', async t => {
  const m = await model(t);
  await m.start();
  const xhr = new m.XHR();
  xhr.open('PATCH', m.url);
  xhr.setRequestHeader('content-type', 'multipart/form-data; boundary=PRIVATE');
  xhr.send({parts:['PRIVATE']});
  xhr.mime = 'application/json; token=PRIVATE';
  xhr.finish();
  const result = await m.get(1, {include:['headers']});
  assert.deepEqual(result.sections.headers.request, [{ name: 'content-type', value: 'multipart/form-data' }]);
  assert.deepEqual(result.sections.headers.response, [{ name: 'content-type', value: 'application/json', merged: true }]);
  assert.equal(result.row.response.state, 'unsupported');
  assert.equal(xhr.reads, 0);
});

test('notRequested, empty and unsupported retain permitted headers and query without reading JSON', async t => {
  const m = await model(t, 'ios', false, false, true);
  await m.start();
  const xhr = m.send(m.url + '?q=public&other=PRIVATE', 'PRIVATE'.repeat(10000));
  xhr.responseType = 'blob';
  xhr.value = new m.Blob();
  xhr.finish();
  const include = ['request','response','headers'];
  const first = await m.get(1, {include});
  assert.deepEqual(first.row.request, {state:'notRequested'});
  assert.deepEqual(first.row.response, {state:'notRequested'});
  assert.deepEqual(first.sections.query, [{name:'q',value:'public'}]);
  assert.equal(first.sections.headers.request.length, 3);
  assert.equal(first.sections.headers.response.length, 1);
  assert.equal(first.sections.request, undefined);
  assert.equal(first.sections.response, undefined);
  assert.deepEqual((await m.get(1)).sections, {});
  assert.equal(xhr.reads, 0);
  assert.equal(m.readers.length, 0);
  m.send(m.url + '?q=public', null).finish(204);
  const empty = await m.get(2, {include});
  assert.equal(empty.row.request.state, 'empty');
  assert.equal(empty.row.response.state, 'empty');
  assert.deepEqual(empty.sections.query, [{name:'q',value:'public'}]);
  assert.equal(empty.sections.headers.request.length, 3);
  assert.equal(empty.sections.headers.response.length, 1);
  const plain = m.send(m.url, null);
  plain.mime = 'text/plain';
  plain.finish();
  const unsupported = await m.get(3, {include});
  assert.equal(unsupported.row.response.state, 'unsupported');
  assert.equal(unsupported.sections.headers.response[0].value, 'text/plain');
  assert.equal(plain.reads, 0);
});

test('unlisted addresses and redirects remain denied even when no JSON pointers were requested', async t => {
  const m = await model(t, 'ios', false, false, true);
  await m.start();
  const include = ['request','response','headers'];
  const outside = m.send('https://other.test/profile?q=PRIVATE');
  outside.finish();
  const closed = await m.get(1, {include});
  assert.deepEqual(closed.row.request, {state:'denied'});
  assert.deepEqual(closed.row.response, {state:'denied'});
  assert.deepEqual(closed.sections, {});
  assert.equal(outside.reads, 0);
  const xhr = m.send(m.url + '?q=public');
  xhr.responseURL = 'https://other.test/profile';
  xhr.finish();
  const redirected = await m.get(2, {include});
  assert.deepEqual(redirected.row.request, {state:'notRequested'});
  assert.deepEqual(redirected.row.response, {state:'denied'});
  assert.equal(redirected.sections.headers.request.length, 3);
  assert.deepEqual(redirected.sections.query, [{name:'q',value:'public'}]);
  assert.deepEqual(redirected.sections.headers.response, []);
  assert.equal(redirected.sections.response, undefined);
  assert.equal(xhr.reads, 0);
  const handlers = m.context.__RNBoxEmbeddedHandlers;
  const dispatch = handlers.dispatch;
  handlers.dispatch = (...args: unknown[]) => {
    const r = dispatch(...args);
    r.sections.headers.response = m.copy([{name:'content-type',value:'text/plain'}]);
    return r;
  };
  await m.get(2, {include}, 'BAD_RESPONSE');
});

for (const side of ['request', 'response'] as const) {
  test('only ' + side + ' has no pointers, the other direction keeps its JSON projection', async t => {
    const m = await model(t, 'android', false, false, side);
    await m.start();
    const xhr = m.send(m.url + '?q=public');
    xhr.finish();
    const other = side === 'request' ? 'response' : 'request';
    const {row, sections} = await m.get(1, {include:['request', 'response', 'headers']});
    assert.deepEqual(row[side], {state:'notRequested'});
    assert.equal(row[other].state, 'ready');
    assert.equal(sections[side], undefined);
    assert.ok(sections[other].body.length);
    assert.equal(sections.headers.request.length, 3);
    assert.equal(sections.headers.response.length, 1);
    assert.deepEqual(sections.query, [{name:'q',value:'public'}]);
    assert.equal(xhr.reads, side === 'response' ? 0 : 1);
    await m.get(1, {section: side, select:'/important'}, 'SECURE');
    assert.deepEqual((await m.list()).rows[0][side], row[side]);
    const handlers = m.context.__RNBoxEmbeddedHandlers;
    const dispatch = handlers.dispatch;
    for (const [target, info] of [[side, {size:{bytes:42,method:'utf8'}}], [side, {truncated:false}],
      [side, {truncated:true}], [other, {}]] as const) {
      handlers.dispatch = (...args: unknown[]) => {
        const result = m.copy(dispatch(...args));
        const item = result.action === 'get' ? result.row : result.rows[0];
        item[target] = m.copy({state:'notRequested', ...info});
        return result;
      };
      await m.get(1, {include:['headers']}, 'BAD_RESPONSE');
      await m.list({}, 'BAD_RESPONSE');
      await m.list({mode:'changes'}, 'BAD_RESPONSE');
    }
  });
}

test('the probe rejects nonempty body and preview for a direction that is not ready', async t => {
  const m = await model(t);
  await m.start();
  m.send().finish();
  const handlers = m.context.__RNBoxEmbeddedHandlers;
  const dispatch = handlers.dispatch;
  for (const side of ['request', 'response']) {
    for (const state of ['pending', 'missing', 'interrupted', 'unsupported', 'empty', 'invalid']) {
      handlers.dispatch = (...args: unknown[]) => {
        const result = m.copy(dispatch(...args));
        result.row[side] = m.copy({ state });
        return result;
      };
      await m.get(1, { include: [side] }, 'BAD_RESPONSE');
      await m.get(1, {}, 'BAD_RESPONSE');
      await m.get(1, { section: side, select: '/important' }, 'BAD_RESPONSE');
    }
  }
  handlers.dispatch = dispatch;
  m.send();
  const pending = await m.get(2, { section: 'response', select: '/important' });
  assert.equal(pending.row.response.state, 'pending');
  assert.deepEqual(pending.sections.response.body, []);
});

test('unlisted requests cannot expose sizes, truncation flags or data states in get or list', async t => {
  const m = await model(t);
  await m.start();
  m.send('https://other.test/profile').finish();
  const handlers = m.context.__RNBoxEmbeddedHandlers;
  const dispatch = handlers.dispatch;
  for (const side of ['request', 'response']) {
    for (const extra of [{ size: { bytes: 442, method: 'utf8' } }, { truncated: true }, { truncated: false },
      { state: 'ready' }, { state: 'pending' }, { state: 'empty' }]) {
      handlers.dispatch = (...args: unknown[]) => {
        const result = m.copy(dispatch(...args));
        const row = result.action === 'get' ? result.row : result.rows[0];
        row[side] = m.copy({ state: 'denied', ...extra });
        return result;
      };
      await m.get(1, {}, 'BAD_RESPONSE');
      await m.list({}, 'BAD_RESPONSE');
      await m.list({ mode: 'changes' }, 'BAD_RESPONSE');
    }
  }
});

test('unlisted timing can only repeat the summary timestamps, including before loadend', async t => {
  const m = await model(t);
  await m.start();
  const xhr = m.send('https://other.test/profile');
  const handlers = m.context.__RNBoxEmbeddedHandlers;
  const dispatch = handlers.dispatch;
  const timing = { include: ['timing'] };
  assert.deepEqual((await m.get(1, timing)).sections.timing, { sendMs: 1 });
  async function reject(value: object) {
    handlers.dispatch = (...args: unknown[]) => {
      const result = m.copy(dispatch(...args));
      result.sections.timing = m.copy(value);
      return result;
    };
    await m.get(1, timing, 'BAD_RESPONSE');
    handlers.dispatch = dispatch;
  }
  await reject({ sendMs: 1, loadendMs: 1 });
  await reject({ sendMs: 2 });
  m.tick(12);
  xhr.finish();
  assert.deepEqual((await m.get(1, timing)).sections.timing, { sendMs: 1, loadendMs: 13 });
  await reject({ sendMs: 1 });
  await reject({ sendMs: 1, loadendMs: 14 });
  await reject({ sendMs: 0, loadendMs: 13 });
  m.send('https://other.test/another');
  await m.call('stop');
  assert.equal((await m.get(2, timing)).row.response.state, 'interrupted');
});

test('routing and readiness must be present on the serialized row itself', async t => {
  const m = await model(t);
  await m.start();
  m.send().finish();
  const handlers = m.context.__RNBoxEmbeddedHandlers;
  const dispatch = handlers.dispatch;
  for (const mutate of [
    (row: object) => Object.setPrototypeOf(row, {}),
    (row: object) => Object.defineProperty(row, Symbol(), { value: 'hidden' }),
  ]) {
    handlers.dispatch = (...args: unknown[]) => {
      const result = m.copy(dispatch(...args));
      mutate(result.row);
      return result;
    };
    await m.get(1, {}, 'BAD_RESPONSE');
  }
  for (const field of ['url', 'method', 'state']) {
    handlers.dispatch = (...args: unknown[]) => {
      const result = m.copy(dispatch(...args));
      const target = field === 'state' ? result.row.response : result.row;
      Object.setPrototypeOf(target, { [field]: target[field] });
      delete target[field];
      return result;
    };
    await m.get(1, { include: ['response'] }, 'BAD_RESPONSE');
  }
});

test('idle metadata does not traverse the detail policy, and start still checks live grants', async t => {
  const m = await model(t);
  const old = structuredClone(m.bridge.policy);
  let checks = 0;
  m.bridge.policy = new Proxy(m.bridge.policy, { ownKeys(target) { checks++; return Reflect.ownKeys(target); } });
  m.send().finish();
  assert.equal(checks, 0);
  m.bridge.policy.networkInspector.routes[0]!.response.pointers = [];
  await m.start({}, 'UNSUPPORTED');
  assert(checks > 0);
  m.bridge.policy = old;
  await m.start({}, 'UNSUPPORTED');
});

test('a changed route revokes an active capture before the next response body read', async t => {
  const m = await model(t);
  await m.start();
  const xhr = m.send();
  m.bridge.policy.networkInspector.routes[0]!.response.pointers = [];
  xhr.finish();
  assert.equal(xhr.reads, 0);
  await m.list({}, 'UNSUPPORTED');
});

test('live policy comparison tolerates reordered keys and rejects accessors without invoking them', async t => {
  const m = await model(t);
  const response = m.bridge.policy.networkInspector.routes[0]!.response;
  m.bridge.policy.networkInspector.routes[0]!.response = { pointers: response.pointers, headers: response.headers };
  await m.start();
  const xhr = m.send();
  let reads = 0;
  Object.defineProperty(m.bridge.policy.networkInspector.routes[0]!.response, 'pointers', {
    enumerable: true, get() { reads++; return response.pointers; },
  });
  xhr.finish();
  assert.equal(xhr.reads, 0);
  assert.equal(reads, 0);
  await m.list({}, 'UNSUPPORTED');
});

test('an incompatible endpoint gets no capabilities, commands or reconnect loop', async () => {
  for (const [native, peer] of [[4, 5], [5, 4], [undefined, 5]] as const) {
    let socket!: Socket;
    const frames: unknown[] = [];
    class Socket {
      static OPEN = 1;
      readyState = 1;
      constructor() { socket = this; }
      onmessage!: (e: { data: string }) => Promise<void>;
      onclose!: (e: { reason: string }) => void;
      send(frame: string) { frames.push(JSON.parse(frame)); }
      close(code: number, reason: string) {
        assert.equal(code, 4001);
        assert.equal(reason, 'VERSION_MISMATCH');
        this.readyState = 3;
        this.onclose({ reason });
      }
    }
    const { config } = networkFixture('android');
    const bridge = { ...config.installation, ...config.connection, version: native, capabilities: [],
      runtime: randomUUID(), execute() { assert.fail('unexpected dispatch'); } };
    const context = createContext({
      WebSocket: Socket, clearTimeout() {}, setTimeout() { assert.fail('unexpected reconnect'); },
      require: () => ({ NativeModules: { RNBoxDevToolsBridge: bridge }, Platform: { OS: 'android' } }),
    });
    runInContext(script, context);
    await socket.onmessage({ data: JSON.stringify({ version: peer, serverToken: bridge.serverToken }) });
    if (peer === 5) {
      assert.deepEqual(frames, [{ version: native ?? 0 }]);
      socket.onclose({ reason: 'VERSION_MISMATCH' });
    } else {
      assert.deepEqual(frames, []);
      assert.equal(socket.readyState, 3);
    }
  }
});
