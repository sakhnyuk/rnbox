import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const load = createRequire(resolve('metro.cjs'));
const events = load('./src/devtools/events.cjs');
const createLocalNetwork = load('./src/devtools/network-session.cjs');
const api = load('./packages/client/dist/network-local.js');
const { maskUrl } = load('@rnbox/client/network-mask');

test('authentication operations and the self resource remain identifiable without credentials', () => {
  for (const path of ['auth/login', 'auth/logout', 'auth/refresh', 'users/me', 'account/self']) {
    const endpoint = 'https://shop.example/v1/' + path;
    assert.equal(maskUrl(endpoint), endpoint);
  }
  for (const path of ['auth/login/alice', 'auth/token/bob', 'auth/bob', 'auth/refresh/abc', 'users/23', 'users/alice'])
    assert.match(maskUrl('https://shop.example/v1/' + path), /\/:redacted$/);
});

test('only the local session exposes network hooks', () => {
  assert.equal(typeof createLocalNetwork, 'function');
  assert.deepEqual(events({session:true}).helpers.networkHooks, {});
  assert.equal(events({}).helpers.networkHooks, undefined);
});

test('app bootstrap and network runtime have a closed dependency graph without Node builtins', () => {
  const babel = load('@babel/core');
  const visited = new Set<string>();
  const mask = load.resolve('@rnbox/client/network-mask');
  assert.equal(mask, resolve('packages/client/dist/network-mask.js'));
  function check(filename: string) {
    if (visited.has(filename) || filename.endsWith('.json')) return;
    visited.add(filename);
    const ast = babel.parseSync(readFileSync(filename,'utf8'), { configFile: false, babelrc: false });
    function dependency(specifier: string) {
      assert(!isBuiltin(specifier), filename + ' imports ' + specifier);
      const resolved = createRequire(filename).resolve(specifier);
      assert(specifier.startsWith('.') || resolved === mask, filename + ' imports ' + specifier);
      check(resolved);
    }
    babel.traverse(ast, {
      enter({ node }: any) {
        if (node.type === 'CallExpression' && (node.callee.name === 'require' || node.callee.type === 'Import')) {
          assert.equal(node.arguments[0]?.type, 'StringLiteral', filename);
          dependency(node.arguments[0].value);
        } else if (node.type === 'ImportExpression' || node.type === 'ImportDeclaration' ||
            node.type === 'ExportAllDeclaration' || (node.type === 'ExportNamedDeclaration' && node.source)) {
          assert.equal(node.source.type, 'StringLiteral', filename);
          dependency(node.source.value);
        }
      },
    });
  }
  check(load.resolve('./src/devtools/embedded-bootstrap.cjs'));
  assert(visited.has(load.resolve('./src/devtools/network-session.cjs')));
  assert(visited.has(mask));
  assert(!visited.has(load.resolve('./src/devtools/network-transforms.cjs')));
});

const fixtureRoot = process.env.RNBOX_NETWORK_FIXTURE;
const url = 'https://warehouse.example/v1/catalog/stock';
function fixture(platform = 'android') {
  const global: any = { performance, setTimeout, clearTimeout, Promise, Event, EventTarget };
  const root = {}, target = { __nativeTag: 31 }, canonical = { publicInstance: target };
  const runtime: any = {
    roots: new Set([root]), now: () => performance.now(), observing: () => true,
    bytes: (s: string) => Buffer.byteLength(s), inspector: {
      target: (tag: number) => tag === 31 && canonical,
      own: (o: any, k: string) => Object.getOwnPropertyDescriptor(o, k)?.value,
    },
  };
  runtime.events = events({ global, session: true, ...runtime });
  const dev = global.__RNBoxDevTools = { ...runtime.events.helpers };
  const revision = randomUUID();
  const locations = load('./src/devtools/embedded-locations.cjs')({
    revision, url: 'http://localhost/app.bundle', ranges: [[3,4]], files: ['src/client.ts', 'src/Checkout.tsx'],
    lines: { 3: [200, [[0,0,14,5]]], 4: [200, [[0,1,38,12]]] },
  }, () => observer.invalidateMap());
  const observer = createLocalNetwork({ global, runtime, locations });
  const scope = { runtime: randomUUID(), connectionId: randomUUID() };
  const frames: any[] = [], order: string[] = [];
  function configure(transport?: Function) {
    observer.configure({ scope, platform }, () => {}, transport);
  }
  function forward(frame: any) {
    frames.push(frame);
    order.push(frame.type);
    return Promise.resolve();
  }
  function call(q: any) {
    const id = randomUUID();
    const peer = { ...observer.ready(), capabilities: ['network','press','react'], platform, bundleRevision: locations.revision() };
    const result = observer.dispatch(q, { ...scope, id, timeoutMs: 1000, signal: new AbortController().signal });
    return q.op === 'network' ? api.checkedNetworkLog(peer, result) :
      api.checkedResult(peer, api.inspectorCommand.parse(q), result, id);
  }
  function inspect(action: string, fields = {}) { return call({ op: 'networkInspector', action, ...fields }); }
  const log = (mode = 'read') => call({ op: 'network', mode });
  const get = (rowId: number, ...include: string[]) => inspect('get', { rowId, generation: 1,
    selection: include.length ? { include } : {} }).sections;
  return { global, observer, runtime, configure, forward, scope, dev, target, root, locations, log, get, inspect, frames, order };
}

class Xhr extends EventTarget {
  readyState = 0;
  status = 0;
  responseType = '';
  response: unknown;
  open(_method: string, _url: string) { this.readyState = 1; }
  send(_value?: unknown) {}
  setRequestHeader(_name: string, _value: string) {}
  getAllResponseHeaders() { return 'Content-Type: application/json\r\nSet-Cookie: private'; }
  done(response: unknown, event = 'load') {
    this.status = 200;
    this.readyState = 4;
    this.response = response;
    this.dispatchEvent(new Event(event));
    this.dispatchEvent(new Event('loadend'));
  }
}
function setup() {
  const f = fixture();
  f.global.XMLHttpRequest = class extends Xhr {};
  return f;
}
function send(f: ReturnType<typeof fixture>, body = '{"n":9,"pin":41}') {
  const xhr = new f.global.XMLHttpRequest();
  xhr.open('POST', url + '?hidden');
  xhr.setRequestHeader('X-Zone','north');
  xhr.setRequestHeader('Authorization','Bearer hidden');
  xhr.send(body);
  return xhr;
}

test('history starts before configure, survives same-runtime reconnect and clears in one operation', () => {
  const f = setup();
  f.observer.install();
  f.observer.install();
  send(f).done('{"stock":27,"secret":"hidden"}');
  f.configure();
  assert.equal(f.log().requests.length, 1);
  assert.doesNotMatch(JSON.stringify(f.log()), /hidden|cookie|authorization|secret|pin/i);
  assert.equal(f.get(1).response.shape[1].value, 27);
  assert.equal(f.get(1).headers.request[0].value, 'north');
  f.observer.disconnect();
  send(f).done('{"orderId":99}', 'abort');
  f.scope.connectionId = randomUUID();
  f.configure();
  assert.equal(f.log().requests[1].state, 'abort');
  const old = send(f);
  assert.equal(f.inspect('clear').generation, 2);
  old.done('{"n":8}');
  assert.deepEqual(f.log().requests, []);
  assert.throws(() => f.get(1), { code: 'STALE_REF' });
  assert.throws(() => f.inspect('list', { mode:'snapshot', after: 0, generation: 1, limit: 2 }), { code: 'STALE_CURSOR' });
  assert.equal(f.log('clear').generation, 3);
});

test('bypass fetch preserves the promise and receiver and never consumes streams or reads init getters', async () => {
  const f = setup();
  let calls = 0;
  const promise = Promise.resolve({ status: 204, get body() { return assert.fail('stream read'); } });
  f.global.fetch = function (this: any) { assert.equal(this, f.global); calls++; return promise; };
  f.observer.install();
  const request = f.global.fetch(url, { get body() { return assert.fail('unexpected getter'); } });
  assert.equal(request, promise);
  await request;
  f.configure();
  const row = f.log().requests[0];
  assert.equal(row.via, 'fetch');
  assert.equal(row.delegated, undefined);
  assert.equal(row.response.state, 'unavailable');
  assert.equal(row.status, 204);
  assert.equal(calls, 1);
});

test('body readers are bounded, stale callbacks are inert, history and wire report loss', () => {
  const f = setup();
  const jobs: any[] = [];
  f.global.Blob = Blob;
  f.global.FileReader = class {
    readAsText() { jobs.push(this); }
    abort() { jobs.splice(jobs.indexOf(this), 1); }
  };
  f.observer.install();
  f.configure();
  for (let i = 0; i < 5; i++) {
    const xhr = send(f);
    xhr.responseType = 'blob';
    xhr.done(new Blob(['{}']));
  }
  assert.equal(jobs.length, 4);
  assert.equal(f.get(5).response.state, 'overloaded');
  const callback = jobs[0].onload;
  f.log('clear');
  callback();
  assert.equal(jobs.length, 0);
  for (let i = 0; i < 210; i++) send(f).done('invalid');
  assert.equal(f.log().requests.length, 100);
  assert.equal(f.log().dropped, 110);
  assert(f.inspect('list', { mode: 'changes', after: 0, limit: 25 }).lost > 0);
  for (let i = 0; i < 35; i++) send(f).done(JSON.stringify(Array(800).fill('ordinary')));
  assert(f.log().dropped > 145);
  assert(Buffer.byteLength(JSON.stringify(f.log())) < 1024 * 1024);
});

// Optional integration suite uses an offline fixture's installed, unmodified RN and
// Metro modules. Only the native boundary, clock-independent events and UI are doubles.
const lib = 'react-native/Libraries/';
const cache = new Map<string,string>();
function installation() {
  const app = createRequire(join(fixtureRoot!, 'package.json'));
  const rn = createRequire(app.resolve('react-native/package.json'));
  const expo = existsSync(join(fixtureRoot!, 'node_modules/expo/package.json'));
  const babel = expo ? createRequire(app.resolve('expo/package.json')).resolve('@expo/metro-config/babel-transformer')
    : createRequire(app.resolve('@react-native/metro-config')).resolve('@react-native/metro-babel-transformer');
  function source(file: string) {
    const [name, ...path] = file.split('/');
    const manifest = (name === 'react-native' || name === 'expo' ? app : rn).resolve(name + '/package.json');
    return join(dirname(manifest), ...path);
  }
  return { babel, source };
}
function compiled(file: string, platform: string) {
  const key = platform + file;
  if (cache.has(key)) return cache.get(key)!;
  const projectRoot = fixtureRoot!;
  const { babel, source } = installation();
  const filename = source(file);
  const src = readFileSync(filename,'utf8');
  const dep = createRequire(babel);
  const adapter = load('./src/devtools/embedded-transform.cjs');
  const args = { filename, src, options: { projectRoot, platform, dev: true, type: 'module',
    hermesParser: true, enableBabelRuntime: true, customTransformOptions: { routerRoot: 'app', engine: 'hermes' } }, plugins: [] };
  const result = adapter.run(babel, () => adapter.transform(args));
  const code = dep('@babel/generator').default(result.ast).code;
  cache.set(key, code);
  return code as string;
}
function stock(platform: string) {
  const f = fixture(platform);
  const sent: any[] = [], instances: any[] = [];
  const native = { sendRequest(...args: any[]) {
    assert.equal(this, native);
    f.order.push('send');
    sent.push(args);
  } };
  const attributes = new WeakMap<any,any>();
  class Target extends EventTarget {
    constructor() { super(); instances.push(this); }
  }
  class Emitter { addListener() { return { remove() {} }; } }
  const imports: any = {
    NativeNetworkingAndroid: native, NativeNetworkingIOS: native, NativeEventEmitter: Emitter,
    RCTDeviceEventEmitter: new Emitter(), Platform: { OS: platform }, EventTarget: Target, Event,
    convertRequestBody: (data: unknown) => ({ string: data }), BlobManager: { isAvailable: true, addNetworkingHandler() {} },
    ReactNativeFeatureFlags: { shouldPressibilityUseW3CPointerEventsForHover: () => false },
    EventHandlerAttributes: {
      getEventHandlerAttribute: (o: any, name: string) => attributes.get(o)?.[name],
      setEventHandlerAttribute(o: any, name: string, fn: Function) {
        attributes.set(o, { ...attributes.get(o), [name]: fn });
      },
    },
    EventTargetInternals: { dispatchTrustedEvent(o: any, event: any) {
      attributes.get(o)?.[event.type]?.call(o,event);
      o.dispatchEvent(event);
    } },
  };
  function evaluate(file: string) {
    const dep = createRequire(installation().source(file));
    const module = { exports: {} as any };
    const require = (path: string) => {
      if (!path.startsWith('.')) return dep(path);
      const value = imports[path.split('/').at(-1)!];
      return { __esModule: true, default: value, ...value };
    };
    const fn = runInNewContext('(function(module,exports,require){' + compiled(file, platform) + '\n})', f.global);
    fn(module, module.exports, require);
    return module.exports.default;
  }
  Object.assign(f.global, { global: f.global, __DEV__: true, process: { env: { NODE_ENV: 'test' } },
    ArrayBuffer, Blob, FileReader: class {
      result = '';
      onload!: Function;
      readAsText(blob: Blob) { void blob.text().then(text => { this.result = text; this.onload?.(); }); }
    } });
  imports.BlobManager.createFromOptions = (value: Blob) => value;
  imports.RCTNetworking = evaluate(lib + 'Network/RCTNetworking.' + platform + '.js');
  f.global.XMLHttpRequest = evaluate(lib + 'Network/XMLHttpRequest.js');
  evaluate('whatwg-fetch/dist/fetch.umd.js');
  f.observer.install();
  function complete(xhr: any, value: unknown) {
    const rid = xhr._requestId;
    assert.equal(typeof rid, 'number');
    xhr.__didReceiveResponse(rid, 200, { 'Content-Type': 'application/json', 'Set-Cookie': 'hidden' }, url);
    xhr.__didReceiveData(rid, value);
    xhr.__didCompleteResponse(rid, '', false);
  }
  const last = () => instances.filter(x => x instanceof f.global.XMLHttpRequest).at(-1);
  return { ...f, sent, instances, last, native, complete, evaluate };
}

for (const os of ['ios','android']) test(os + ' transformed stock fetch and XHR retain caller chains, one send and one row',
  { skip: !fixtureRoot }, async () => {
    const f = stock(os);
    const app = new Function('g', 'url', 'function request(){return g.fetch(url,{method:"POST",body:\'{"count":7,"password":"hidden"}\'})}\n' +
      'return function Checkout(){return request()}()\n//# sourceURL=http://localhost/app.bundle');
    const promise = app(f.global,url);
    assert.equal(f.sent.length, 1);
    if (os === 'ios') f.sent[0][1](81);
    f.complete(f.last(), new Blob(['{"stock":9,"pin":22}']));
    await promise;
    f.configure(f.forward);
    const log = f.log();
    assert.equal(log.requests.length, 1);
    const row = log.requests[0];
    assert.equal(row.via, 'fetch');
    assert.equal(row.delegated, true);
    assert.equal(row.source.file, 'src/client.ts');
    assert.equal(row.frames[0].file, 'src/Checkout.tsx');
    assert.equal(row.response.shape[1].value, 9);
    assert.doesNotMatch(JSON.stringify(log), /hidden|password|cookie|pin/i);
    const xhr = new f.global.XMLHttpRequest();
    xhr.open('GET', url);
    xhr.responseType = 'json';
    xhr.onreadystatechange = () => { if (xhr.readyState === 4) xhr.response.stock = 999; };
    xhr.send();
    if (os === 'ios') f.sent[1][1](82);
    f.complete(xhr, '{"stock":42}');
    assert.equal(xhr.response.stock, 999);
    assert.equal(f.get(2).response.shape[1].value, 42);
    assert.equal(f.log().requests[1].via, 'xhr');
    f.locations.invalidate();
    assert.deepEqual(f.get(1).initiator, { reason: 'staleMap' });
    assert.equal(f.log().generation, 1);
  });

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const completion = (frame: any, bytes: number) => ({
  scope: frame.scope, data: { ...frame.data, section: { state: 'ready', dropped: 0, connections: [],
    transactions: [{ ordinal: 1, kind: 'initial', basis: 'firstExchange', outcome: 'completed',
      protocol: 'unknown', reuse: 'unknown', cache: 'unknown', connectionOrdinals: [], metrics: [
        { name: 'responseBody', state: 'ready', quality: 'measured', unit: 'bytes', bytes,
          source: frame.platform === 'ios' ? 'urlSession' : 'okhttp',
          counter: frame.platform === 'ios' ? 'countOfResponseBodyBytesReceived' : 'responseBodyEnd' },
      ] }] } },
});

for (const os of ['ios','android']) {
  test(os + ' transformed native sends bind overlapping attempts by callback and exact scoped RID', {
    skip: !fixtureRoot,
  }, async t => {
    const f = stock(os);
    t.after(() => f.observer.disconnect());
    f.configure(f.forward);
    const trace = f.inspect('start', { extensions: ['transport'] });
    assert.throws(() => f.inspect('start', { extensions: ['transport'] }), { code: 'SESSION_BUSY' });
    let nested: any;
    const outer = new f.global.XMLHttpRequest();
    outer.open('POST', url);
    Object.defineProperty(outer._headers, 'test', { enumerable: true, get() {
      f.order.push('getter');
      nested = send(f);
      return 'north';
    } });
    if (os === 'ios') {
      // RN iOS forwards headers by reference. Its last conversion is the body spread.
      f.global.__NETWORK_REPORTER__ = { createDevToolsRequestId() {
        delete f.global.__NETWORK_REPORTER__;
        f.order.push('getter');
        nested = send(f);
      } };
    }
    outer.send('{}');
    assert.equal(f.sent.length, 2);
    if (os === 'ios') {
      assert.deepEqual(f.order, ['getter','open','send','open','send']);
      f.sent[1][1](101);
      f.sent[0][1](102);
    } else assert.deepEqual(f.order, ['getter','open','send','confirm','open','send','confirm']);
    assert.deepEqual(f.frames.filter(x => x.type === 'open').map(x => x.data.attempt), [1,2]);
    for (const frame of f.frames) {
      assert.equal(frame.data.traceId, trace.traceId);
      assert.doesNotMatch(JSON.stringify(frame), /warehouse|headers|hidden|url|body/);
      (frame.type === 'open' ? api.nativeOpen : api.nativeConfirm).parse(frame.data);
    }
    f.locations.invalidate();
    const confirmed = f.frames.filter(x => x.type === 'confirm');
    const result = (rid: number, bytes: number) => completion({ ...confirmed.find(x => x.data.rid === rid), platform: os }, bytes);
    const other = result(outer._requestId, 777);
    f.observer.transportComplete({ ...other, scope: { ...f.scope, connectionId: randomUUID() } });
    f.observer.transportComplete({ ...other, data: { ...other.data, rid: nested._requestId } });
    await tick();
    assert.equal(f.get(1, 'transport').transport.state, 'pending');
    const first = result(outer._requestId, 12), second = result(nested._requestId, 34);
    f.complete(nested, '{}');
    f.complete(outer, '{}');
    f.observer.transportComplete(first);
    f.observer.transportComplete(second);
    await tick();
    assert.equal(f.get(1, 'transport').transport.transactions[0].metrics[0].bytes, 12);
    assert.equal(f.get(2, 'transport').transport.transactions[0].metrics[0].bytes, 34);
    send(f);
    f.inspect('stop', { traceId: trace.traceId });
    assert.equal(f.order.at(-1), 'revoke');
    assert.equal(f.get(3,'transport').transport.state, 'unavailable');
    assert.equal(f.log().requests.length, 3);
  });

  test(os + ' failed transport and native exceptions cannot delay, swallow or replay application sends',
    { skip: !fixtureRoot }, async t => {
      const f = stock(os);
      t.after(() => f.observer.disconnect());
      f.configure((frame: any) => { f.forward(frame); return Promise.reject(new Error('hidden')); });
      f.inspect('start', { extensions: ['transport'] });
      send(f);
      assert.equal(f.sent.length, 1);
      await tick();
      assert.equal(f.get(1,'transport').transport.state, 'unavailable');
      const error = new Error('hidden');
      let calls = 0;
      f.native.sendRequest = () => { calls++; throw error; };
      assert.throws(() => send(f), e => e === error);
      assert.equal(calls, 1);
      assert.equal(f.observer.ready().networkInspector.extensions.transport, undefined);
      assert.doesNotMatch(JSON.stringify(f.log()), /hidden/);
    });
}

test('all reviewed sites register, production and changed source stay untouched', { skip: !fixtureRoot }, () => {
  const transform = load('./src/devtools/network-transforms.cjs').session;
  const expo = hasExpo ? ['expo/src/winter/runtime.native.ts', 'expo/build/winter/runtime.native.js',
    'expo/src/winter/fetch/fetch.ts', 'expo/build/winter/fetch/fetch.js',
    'expo/src/winter/fetch/FetchResponse.ts', 'expo/build/winter/fetch/FetchResponse.js'] : [];
  for (const file of [...expo, 'react-native/src/setup-env.js', lib + 'Core/setUpXHR.js', lib + 'Core/setUpReactRefresh.js',
    lib + 'Core/setUpReactDevTools.js', lib + 'Renderer/implementations/ReactFabric-dev.js',
    lib + 'Pressability/Pressability.js', 'react-native/src/private/webapis/dom/events/EventTarget.js',
    'react-native/src/private/renderer/events/dispatchNativeEvent.js', 'metro-runtime/src/modules/HMRClient.js',
    'whatwg-fetch/fetch.js', 'whatwg-fetch/dist/fetch.umd.js', lib + 'Network/XMLHttpRequest.js',
    lib + 'Network/RCTNetworking.android.js', lib + 'Network/RCTNetworking.ios.js']) {
    const platform = file.endsWith('.ios.js') ? 'ios' : 'android';
    const code = compiled(file, platform);
    assert.match(code, /networkHooks/, file);
    if (file.includes('HMRClient')) assert.match(code, /invalidateMap/);
    const filename = installation().source(file);
    const src = readFileSync(filename,'utf8');
    const options = { platform, projectRoot: fixtureRoot, dev: true };
    assert.match(transform({ filename, src, options }), /networkHooks/, file);
    for (const change of [{ dev: false }, { dev: 'false' }, { type: 'asset' }, { platform: 'web' },
      { customTransformOptions: { environment: 'node' } }, { customTransformOptions: { environment: 'react-server' } }]) {
      assert.equal(transform({ filename, src, options: { ...options, ...change } }), src);
    }
    if (file.includes('RCTNetworking')) {
      const other = platform === 'ios' ? 'android' : 'ios';
      assert.equal(transform({ filename, src, options: { ...options, platform: other } }), src);
    }
    assert.equal(transform({ filename, src: src + ' ', options }), src + ' ');
  }
});

test('local pins follow dependency layouts and reject unrelated files, manifest drift and escaping links',
  { skip: !fixtureRoot }, t => {
    const transform = load('./src/devtools/network-transforms.cjs').session;
    const root = mkdtempSync(join(tmpdir(), 'rnbox-network-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const workspace = join(root, 'workspace'), projectRoot = join(workspace, 'apps/demo');
    mkdirSync(projectRoot, { recursive: true });
    const file = 'Libraries/Network/XMLHttpRequest.js';
    const src = readFileSync(installation().source('react-native/' + file), 'utf8');
    const options = { projectRoot, platform: 'ios', dev: true };
    const apply = (filename: string) => transform({ src, filename, options });
    function write(path: string, value: string) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, value);
    }
    function install(path: string, name = 'react-native') {
      write(join(path, 'package.json'), JSON.stringify({ name, version: '0.0.0-test' }));
      const target = join(path, file);
      write(target, src);
      return target;
    }
    // No other packages are installed. A nested dependency can use a different
    // reviewed copy from the application, including an isolated pnpm peer set.
    const hoisted = install(join(workspace, 'node_modules/react-native'));
    const nested = install(join(projectRoot, 'node_modules/feature/node_modules/react-native'));
    const store = join(workspace, 'node_modules/.pnpm/react-native@fixture/node_modules/react-native');
    const real = install(store);
    const link = join(projectRoot, 'node_modules/react-native');
    symlinkSync(store, link, 'dir');
    for (const filename of [hoisted, nested, real, join(link, file)]) {
      assert.match(apply(filename), /networkHooks/);
      assert.match(apply(relative(projectRoot, filename)), /networkHooks/);
    }
    assert.equal(apply(install(join(root, 'other/node_modules/react-native'))), src);
    assert.equal(apply(install(join(projectRoot, 'src/react-native'))), src);
    assert.equal(apply(install(join(projectRoot, 'node_modules/pretender'))), src);
    assert.equal(apply(install(join(projectRoot, 'node_modules/another/node_modules/react-native'), 'pretender')), src);
    write(join(dirname(hoisted), 'package.json'), '{"name":"unrelated"}');
    assert.equal(apply(hoisted), src);
    write(nested, src + ' ');
    assert.equal(apply(nested), src);
    rmSync(nested);
    symlinkSync(real, nested);
    assert.equal(apply(nested), src);
    rmSync(join(store, 'package.json'));
    assert.equal(apply(real), src);
  });

// Execute the pinned renderer's dispatch functions. Substitute the renderer's
// plugin queue and native instance lookup, leaving both observation sites intact.
function renderer(global: any) {
  const filename = installation().source(lib + 'Renderer/implementations/ReactFabric-dev.js');
  const src = load('./src/devtools/network-transforms.cjs').session({ filename, src: readFileSync(filename,'utf8'),
    options: { platform: 'android', dev: true, projectRoot: fixtureRoot } });
  const part = (from: string, to: string) => src.slice(src.indexOf('function ' + from + '('), src.indexOf('function ' + to + '('));
  const dispatch = part('executeDispatch','executeDirectDispatch') + part('dispatchEvent','injectInternals');
  const register = src.slice(src.indexOf('registerEventHandler && registerEventHandler(dispatchEvent);'))
    .split('\n')[0];
  return runInNewContext(`(function() {
    let listener, native, eventQueue, hasError, caughtError, _enableNativeEventTargetEventDispatching = false;
    const registerEventHandler = fn => { native = fn; };
    const getPublicInstance = o => o, getNodeFromInstance$1 = o => o, batchedUpdates$1 = fn => fn();
    const reactPrivateInterface = { RawEventEmitter: { emit() {} } };
    const plugins = [{ extractEvents: (type, inst, nativeEvent, target) => ({ nativeEvent, target }) }];
    const accumulateInto = (_, e) => e, forEachAccumulated = (e, fn) => fn(e);
    const executeDispatchesAndReleaseTopLevel = e => executeDispatch(e, listener, e.target);
    ${dispatch}
    ${register}
    return (event, fn) => { listener = fn; native({ stateNode: event.target }, 'topClick', event.nativeEvent); };
  })()`, global);
}

test('private press activation requires the materialized payload, observed synchronous send and native settlement',
  { skip: !fixtureRoot }, async t => {
    const f = stock('android');
    t.after(() => f.observer.disconnect());
    const Pressability = f.evaluate(lib + 'Pressability/Pressability.js');
    const hooks = f.dev.networkHooks;
    const dispatch = renderer(f.global);
    for (const name of ['dom','synthetic','react','refresh']) hooks.site(name);
    f.configure();
    const { traceId } = f.inspect('start', { extensions: ['correlation'] });
    const prepare = () => {
      const ticket = { traceId, nonce: randomUUID(), actionId: randomUUID(), remainingMs: 2000 };
      const e = { scope: f.scope, id: randomUUID(), tag: 31, remainingMs: 2000, ticket };
      assert.equal(f.observer.preparePress(e).armed, true);
      assert(!Object.keys(f.dev).includes('bindTrace'));
      return { ...e, nonce: ticket.nonce, nativeConfirmed: true };
    };
    const cancelled = prepare();
    f.observer.cancel(f.scope, cancelled.id);
    assert(!('bindTrace' in f.dev));
    async function perform(forged: boolean, confirmed: boolean, bypass: boolean) {
      const event = prepare();
      let materialize!: Function;
      assert.equal(f.dev.bindTrace((fn: Function) => { materialize = fn; }), true);
      assert(!('bindTrace' in f.dev));
      const payload: any = {};
      materialize(payload, event.nonce);
      Object.assign(payload, { target: 31, timeStamp: performance.now() });
      const input = { currentTarget: f.target, target: f.target, nativeEvent: forged ? { ...payload } : payload };
      let promise!: Promise<any>;
      const listener = new Pressability({ onPress() {
        if (bypass) promise = Promise.resolve().then(() => send(f));
        else promise = f.global.fetch(url);
      } }).getEventHandlers().onClick;
      dispatch(input, listener);
      const result = f.observer.settlePress({ ...event, nativeConfirmed: confirmed });
      await tick();
      f.complete(f.last(), bypass ? '{}' : new Blob(['{}']));
      await promise;
      f.runtime.events.commit(f.root, { seq: f.sent.length, ms: performance.now() });
      const graph = f.get(f.sent.length, 'correlation').correlation;
      assert.equal(api.directAction(graph), !forged && confirmed && !bypass ? event.ticket.actionId : undefined);
      assert.equal(result.delivered, !forged && confirmed);
      assert(graph.nodes.some((n: any) => n.kind === 'commit'));
    }
    await perform(false,true,false);
    await perform(true,true,false);
    await perform(false,false,false);
    await perform(false,true,true);
    prepare();
    f.observer.disconnect();
    assert(!('bindTrace' in f.dev));
    f.scope.connectionId = randomUUID();
    f.configure();
    assert.equal(f.get(1, 'correlation').correlation.state, 'unavailable');
    assert.equal(f.log().requests.length, 4);
  });

test('unsupported, malformed and interrupted bodies retain states without raw errors or stale source data', () => {
  const f = setup();
  f.global.fetch = () => Promise.resolve({ status: 204 });
  f.observer.install();
  f.configure();
  send(f, 'bad hidden').done('{"bad": "hidden"');
  send(f, JSON.stringify('x'.repeat(65536))).done('hidden', 'timeout');
  send(f).done('hidden', 'error');
  const rows = f.log().requests;
  assert.deepEqual(rows.map((r: any) => [r.request.state, r.response.state, r.state]), [
    ['invalid','invalid','done'], ['tooLarge','failed','timeout'], ['ready','failed','error'],
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /hidden/);
  assert.equal(f.get(1).initiator.reason, 'noFrames');
  f.global.XMLHttpRequest.prototype.send = () => {};
  assert.equal(f.log().source, 'fetch');
  assert.equal(f.log().dropped, 3);
  const page = f.inspect('list', { mode: 'snapshot', limit: 10, after: 0 });
  assert.equal(page.lost, 3);
  assert.deepEqual(page.rows, []);
  assert.throws(() => f.get(1), { code:'UNAVAILABLE' });
});

test('a reentrant independent XHR cannot steal the stock fetch delegation even for the same URL',
  { skip: !fixtureRoot }, async () => {
    const f = stock('android');
    let other: any;
    f.global.__NETWORK_REPORTER__ = { createDevToolsRequestId() {
      delete f.global.__NETWORK_REPORTER__;
      other = send(f);
    } };
    const promise = f.global.fetch(url);
    const xhr = other.constructor;
    assert.equal(f.sent.length, 2);
    assert.equal(f.global.fetch.polyfill, true);
    f.configure();
    const requests = f.log().requests;
    assert.deepEqual(requests.map((r: any) => [r.via, r.delegated]), [['fetch', true], ['xhr', undefined]]);
    f.complete(other, '{}');
    const first = f.instances.find((instance: any) => instance instanceof xhr && instance !== other);
    f.complete(first, new Blob(['{}']));
    await promise;
    assert.equal(f.log().pendingRequests, 0);
  });

test('disconnect revokes live transport, late completion cannot cross connection or history boundaries',
  { skip: !fixtureRoot }, async () => {
    const f = stock('android');
    f.configure(f.forward);
    f.inspect('start', { extensions: ['transport'] });
    const xhr = send(f);
    const old = completion({ ...f.frames[1], scope: { ...f.scope }, platform: 'android' }, 20);
    f.observer.disconnect();
    assert.equal(f.frames[2].type, 'revoke');
    f.scope.connectionId = randomUUID();
    f.configure(f.forward);
    f.observer.transportComplete(old);
    f.complete(xhr, '{"stock":1}');
    await tick();
    assert.equal(f.get(1,'transport').transport.state, 'unavailable');
    assert.equal(f.log().requests[0].response.shape[1].value, 1);
    f.inspect('start', { extensions: ['transport'], durationMs: 20 });
    send(f);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(f.frames.at(-1).type, 'revoke');
    assert.equal(f.get(2,'transport').transport.state, 'unavailable');
  });

test('session hooks install on the actual runtime before first configure', () => {
  const global: any = { performance, setTimeout, clearTimeout };
  const install = load('./src/devtools/runtime.cjs');
  const runtime = install(global, load('./src/devtools/fiber.cjs'), load('./src/devtools/recorder.cjs'),
    events, { session: true, invalidateMap() {} });
  const locations = load('./src/devtools/embedded-locations.cjs')(undefined, () => {});
  const network = createLocalNetwork({ global, runtime, locations });
  assert.equal(global.__RNBoxDevTools.networkHooks, runtime.events.helpers.networkHooks);
  assert.equal(typeof runtime.events.commit, 'function');
  global.XMLHttpRequest = class extends Xhr {};
  network.install();
  const xhr = new global.XMLHttpRequest();
  xhr.open('GET', url);
  xhr.send();
  xhr.done('{"status":"available"}');
  const scope = { runtime: randomUUID(), connectionId: randomUUID() };
  network.configure({ scope, platform:'ios' }, () => {});
  const log = network.dispatch({ op:'network', mode:'read' }, { ...scope, id: randomUUID(), timeoutMs: 500 });
  const result = api.checkedNetworkLog({ ...network.ready(), capabilities:['network'] }, log);
  assert.equal(result.requests[0].reason, 'noMap');
  assert.equal(result.requests[0].response.shape[1].value, 'available');
  network.disconnect();
});

const hasExpo = fixtureRoot && existsSync(join(fixtureRoot, 'node_modules/expo/package.json'));
function winter(platform: string, tree: string) {
  const f = fixture(platform);
  const folder = 'expo/' + tree + '/winter/';
  const suffix = tree === 'src' ? '.ts' : '.js';
  const modules = new Map<string, any>();
  const sent: any[] = [];
  let reads = 0, streams = 0;
  class NativeResponse {
    get status() { return 201; }
    get _rawHeaders() { return [['Content-Type','application/json'], ['Set-Cookie','hidden']]; }
    addListener() {}
    text() { reads++; return Promise.resolve('{"stock":27,"token":"hidden"}'); }
    startStreaming() {
      streams++;
      return Promise.resolve(new TextEncoder().encode('{"stock":32,"token":"hidden"}'));
    }
  }
  class NativeRequest {
    response: NativeResponse;
    constructor(response: NativeResponse) { this.response = response; }
    async start(url: string, init: any, bytes: Uint8Array) {
      sent.push({ url, init, bytes, response: this.response });
      if (url.endsWith('/fail')) throw Error('hidden');
    }
  }
  const stubs: Record<string, any> = {
    './ExpoFetchModule': { ExpoFetchModule: { NativeRequest, NativeResponse } },
    './FormData': { installFormDataPatch() {} }, './setupReactNativeEnvironment': {}, '../../types': {},
    './createBlob': {}, './convertFormData': {}, '../../utils/blobUtils': {},
  };
  function evaluate(name: string): any {
    if (modules.has(name)) return modules.get(name);
    const file = folder + name + suffix;
    const dep = createRequire(installation().source(file));
    const module = { exports: {} };
    modules.set(name, module.exports);
    const require = (path: string) => {
      if (!path.startsWith('.')) return dep(path);
      if (path in stubs) return stubs[path];
      if (path === './fetch' && name === 'runtime.native') return evaluate('fetch/index');
      return evaluate((name.includes('/') ? 'fetch/' : '') + path.slice(2));
    };
    const fn = runInNewContext('(function(module,exports,require){' + compiled(file, platform) + '\n})', f.global);
    fn(module, module.exports, require);
    return module.exports;
  }
  Object.assign(f.global, { global: f.global, __DEV__: true, process: { env: {} },
    FormData, Headers, Request, ReadableStream, TextEncoder, TextDecoder, XMLHttpRequest: class extends Xhr {},
    fetch() { throw Error('unexpected RN fetch'); } });
  f.observer.install();
  evaluate('runtime.native');
  return { ...f, sent, modules, reads: () => reads, streams: () => streams };
}

if (hasExpo) for (const [platform, tree] of [['android','src'], ['ios','build']] as const) {
  test(platform + ' Expo ' + tree + ' lazy default fetch retains startup JSON and does not consume a stream', async () => {
    const f = winter(platform, tree);
    const descriptor = () => Object.getOwnPropertyDescriptor(f.global, 'fetch')!;
    const lazy = descriptor();
    assert.equal(typeof lazy.get, 'function');
    assert.equal(f.observer.ready().networkSources.fetch, 'ready');
    assert.deepEqual(descriptor(), lazy);
    assert(!f.modules.has('fetch/fetch'));
    const app = new Function('g', 'url', 'init', 'function request(){return g.fetch(url, init)}\n' +
      'return function Checkout(){return request()}()\n//# sourceURL=http://localhost/app.bundle');
    let getters = 0;
    const promise = app(f.global, url + '?hidden', { method: 'POST',
      headers: { 'X-Zone':'north', Authorization:'Bearer hidden' },
      get body() { getters++; return '{"count":7,"password":"hidden"}'; } });
    assert.equal(descriptor().value, f.modules.get('fetch/fetch').fetch);
    assert.equal(descriptor().value[Symbol.for('expo.builtin')], true);
    assert.equal(getters, 1);
    const response = await promise;
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].response, response);
    assert.equal(f.sent[0].init.method, 'POST');
    assert.equal(response.bodyUsed, false);
    assert.equal(f.reads(), 0);
    assert.equal(f.streams(), 0);
    const data = await response.json();
    assert.equal(data.token, 'hidden');
    data.stock = 99;
    assert.equal(response.bodyUsed, true);
    assert.equal(f.reads(), 1);
    await assert.rejects(response.text(), /already used/);
    f.configure(f.forward);
    const log = f.log();
    assert.equal(log.requests.length, 1);
    const row = log.requests[0];
    assert.equal(row.via, 'fetch');
    assert.equal(row.delegated, undefined);
    assert.equal(row.url, url);
    assert.equal(row.status, 201);
    assert.equal(row.method, 'POST');
    assert.equal(row.source.file, 'src/client.ts');
    assert.equal(row.frames[0].file, 'src/Checkout.tsx');
    assert.equal(row.request.shape[1].value, 7);
    assert.equal(row.response.shape[1].value, 27);
    assert.equal(row.headers.request[0].value, 'north');
    assert.equal(row.headers.response[0].value, 'application/json');
    assert.doesNotMatch(JSON.stringify(log), /hidden|token|password|cookie|authorization/i);
    assert.deepEqual(f.frames, []);
  });

  test(platform + ' Expo clones use the application read and abort preserves the original rejection', async () => {
    const f = winter(platform, tree);
    f.configure();
    const response = await f.global.fetch(url);
    assert.equal(f.streams(), 0);
    const clone = response.clone();
    assert.equal((await clone.json()).stock, 32);
    assert(!response.bodyUsed);
    assert.equal(f.get(1).response.shape[1].value, 32);
    assert.equal(f.streams(), 1);
    assert.equal(f.reads(), 0);
    const reason = new Error('hidden');
    await assert.rejects(f.global.fetch(url, { signal: AbortSignal.abort(reason) }), (e: any) => e.cause === reason);
    assert.equal(f.sent.length, 1);
    assert.equal(f.log().requests[1].state, 'error');
    assert.doesNotMatch(JSON.stringify(f.log()), /hidden/);
  });

  test(platform + ' Expo fetch isolates overlapping calls, failures, late bodies and replacement', async () => {
    const f = winter(platform, tree);
    f.configure();
    const first = f.global.fetch(url);
    const second = f.global.fetch(url);
    assert.equal(f.log().pendingRequests, 2);
    const [a, b] = await Promise.all([first, second]);
    assert.equal(f.log().pendingRequests, 0);
    assert.equal(f.reads(), 0);
    assert.equal(await b.text(), '{"stock":27,"token":"hidden"}');
    assert.equal(f.get(1).response.state, 'unavailable');
    assert.equal(f.get(2).response.shape[1].value, 27);
    await assert.rejects(f.global.fetch(url + '/fail'), /hidden/);
    assert.equal(f.log().requests[2].state, 'error');
    assert.doesNotMatch(JSON.stringify(f.log()), /hidden/);
    f.log('clear');
    await f.global.fetch(url);
    await a.json();
    assert.equal(f.log().requests[0].response.state, 'unavailable');
    assert.equal(f.sent.length, 4);
    const get = () => assert.fail('readiness evaluated the replacement');
    Object.defineProperty(f.global, 'fetch', { configurable: true, get });
    assert.equal(f.observer.ready().networkSources.fetch, 'unavailable');
    assert.equal(Object.getOwnPropertyDescriptor(f.global, 'fetch')!.get, get);
  });
}

test('installation and readiness leave foreign getters and read-only fetch values alone', () => {
  let accesses = 0;
  for (const desc of [{ get() { accesses++; }, set() { accesses++; }, configurable: true },
    { value: () => {}, writable: false }]) {
    const f = setup();
    Object.defineProperty(f.global, 'fetch', desc);
    const before = Object.getOwnPropertyDescriptor(f.global, 'fetch');
    f.observer.install();
    assert.equal(f.observer.ready().networkSources.fetch, 'unavailable');
    assert.deepEqual(Object.getOwnPropertyDescriptor(f.global, 'fetch'), before);
    assert.equal(accesses, 0);
  }
});

test('the RN lazy polyfill resolves once and remains observable without Expo', { skip: !fixtureRoot }, async () => {
  const f = setup();
  Object.assign(f.global, { global: f.global, __DEV__: true });
  const files: Record<string, string> = {
    '../Utilities/PolyfillFunctions': lib + 'Utilities/PolyfillFunctions.js',
    './defineLazyObjectProperty': lib + 'Utilities/defineLazyObjectProperty.js',
    '../Network/fetch': lib + 'Network/fetch.js',
    'whatwg-fetch': 'whatwg-fetch/dist/fetch.umd.js',
  };
  const cache = new Map<string, any>();
  const Request = f.global.XMLHttpRequest;
  function evaluate(file: string): any {
    if (cache.has(file)) return cache.get(file);
    const dep = createRequire(installation().source(file));
    const module = { exports: {} };
    cache.set(file, module.exports);
    const require = (name: string) => {
      if (name === '../Network/XMLHttpRequest') return { default: Request };
      if (files[name]) return evaluate(files[name]);
      if (name.startsWith('.')) return {};
      return dep(name);
    };
    const fn = runInNewContext('(function(module,exports,require){' + compiled(file, 'android') + '\n})', f.global);
    fn(module, module.exports, require);
    return module.exports;
  }
  evaluate(lib + 'Core/setUpXHR.js');
  assert.equal(typeof Object.getOwnPropertyDescriptor(f.global, 'fetch')?.get, 'function');
  f.observer.install();
  assert.equal(f.observer.ready().networkSources.fetch, 'ready');
  assert.equal(f.global.fetch.polyfill, true);
  assert.notEqual(f.global.fetch, evaluate(files['../Network/fetch']!).fetch);
});
