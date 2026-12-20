import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createContext, runInContext } from 'node:vm';
import { WebSocket } from 'ws';
import { AppError } from '@rnbox/client';
import { bind, connect } from '../src/app/index.js';
import { readConnection } from '../src/app/registry.js';
import { startListener } from '../src/embedded-cli/index.js';
import { cli, environment, install } from './emb-cli-fixture.js';
import { relayPolicy } from './emb-contract-network-fixture.js';

const load = createRequire(import.meta.url);
type Platform = 'ios' | 'android';
type Mode = 'metadata' | 'details' | 'headers';

// Real listener, SDK, IPC, WebSocket and probe. Only the RN environment and
// underlying transformer are simulated. There is no HTTP server or device.
async function runtime(t: TestContext, platform: Platform, mode: Mode) {
  const { root } = environment(t);
  const { item, dir } = await install(t, root, platform);
  const version = 5;
  const profile = relayPolicy(platform);
  const rule = profile.routes[0]!;
  if (mode === 'headers') {
    rule.request.pointers = [];
    rule.response.pointers = [];
    rule.query = ['page'];
  }
  const policy = { testData: false, capabilities: ['network'], ...(mode !== 'metadata' && { networkInspector: profile }) };
  const installation = { ...item, policy };
  writeFileSync(join(dir, 'installation.json'), JSON.stringify(installation));
  await startListener(installation);
  const bridge = { ...installation, version, runtime: randomUUID(), capabilities: [], ...readConnection(item.installationId) };
  const app = await connect({ project: root, targetId: item.installationId });
  const sockets: WebSocket[] = [];
  const timers = new Set<NodeJS.Timeout>();
  const marker = 'PRIVATE-' + randomUUID();
  let leaked = false, closed = false, reads = 0;
  t.after(async () => {
    closed = true;
    try { await app.close(); }
    finally {
      for (const socket of sockets) socket.terminate();
      for (const timer of timers) clearTimeout(timer);
    }
    assert.equal(leaked, false);
  });
  class Socket extends WebSocket {
    constructor(url: string, _protocol: null, options: WebSocket.ClientOptions) {
      super(url, options);
      sockets.push(this);
      const send = this.send.bind(this);
      this.send = (frame: Parameters<WebSocket['send']>[0]) => {
        if (String(frame).includes(marker)) leaked = true;
        send(frame);
      };
    }
  }
  class XHR extends EventTarget {
    readyState = 0;
    status = 0;
    responseType = '';
    responseText = '';
    responseURL = '';
    open(_method: string, url: string) { this.readyState = 1; this.responseURL = url; }
    setRequestHeader(_name: string, _value: string) {}
    getResponseHeader(name: string) { return name.toLowerCase() === 'content-type' ? 'application/json' : null; }
    send(_data: string) { this.readyState = 2; }
    get response() { reads++; return this.responseText; }
    finish(status: number, data: object) {
      this.status = status;
      this.responseText = JSON.stringify(data);
      this.readyState = 4;
      this.dispatchEvent(new Event('loadend'));
    }
  }
  const NativeModules = { RNBoxDevToolsBridge: bridge };
  const context = createContext({
    performance, XMLHttpRequest: XHR, WebSocket: Socket, clearTimeout,
    setTimeout(fn: () => void, ms: number) {
      if (closed) return;
      const timer = setTimeout(fn, ms);
      timers.add(timer);
      return timer;
    },
    require: () => ({ NativeModules, default: NativeModules, Platform: { OS: platform } }),
  });
  const tmp = join(root, 'observer');
  mkdirSync(tmp);
  const files = ['metro', 'babel', 'runtime', 'events', 'devtools'];
  if (mode !== 'metadata') files.push('network-body', 'network-history', 'network-inspector',
    'network-policy', 'network-stack', 'network-wire');
  for (const name of files) {
    const source = name === 'devtools' ? 'experiments/embedded/devtools.js' : 'src/devtools/' + name + '.cjs';
    copyFileSync(source, join(tmp, name + '.cjs'));
  }
  for (const name of ['metro-config', 'metro-babel-transformer']) {
    const dest = join(root, 'node_modules/@react-native', name);
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, 'index.js'), 'exports.transform = args => args;');
  }
  const path = join(tmp, 'metro.cjs');
  const metro = load(path).scoped(path, { version, platform, policy, files });
  const setup = metro.transform({ src: ';', filename: 'node_modules/react-native/src/setup-env.js',
    options: { dev: true, platform, projectRoot: root } });
  runInContext(setup.src, context);
  runInContext('(function(){' + readFileSync('experiments/embedded/probe.js', 'utf8') + '})()', context);
  for (let i = 0; ; i++) {
    try {
      const status = await app.status();
      assert(status.capabilities.network);
      assert.equal(!!status.networkInspector, mode !== 'metadata');
      break;
    } catch (e) {
      if (!(e instanceof AppError && e.code === 'DISCONNECTED') || i === 100) throw e;
      await sleep(20);
    }
  }
  function patch(value: 'false' | false, status: 422 | 200, redirect = false) {
    const req = new XHR();
    req.open('PATCH', rule.origin + rule.path + '?page=3&token=' + marker);
    req.setRequestHeader('content-type', 'application/json');
    req.setRequestHeader('authorization', marker);
    req.send(JSON.stringify({ important: value, notes: marker }));
    if (redirect) req.responseURL = 'https://other.invalid/redirect';
    req.finish(status, status === 422 ? { error: 'invalid', notes: marker } : { id: 101, important: value, title: marker });
  }
  return { app, root, patch, origin: rule.origin, reads: () => reads };
}

for (const platform of ['ios', 'android'] as const) {
  for (const mode of ['metadata', 'details', 'headers'] as const) {
    test('Embedded SDK through probe on simulated ' + platform + ' with ' + mode, async t => {
      const { app, patch, origin, reads } = await runtime(t, platform, mode);
      const net = app.networkInspector;
      const start = { capture: 'details', policy: 'relay' } as const;
      if (mode === 'metadata') await assert.rejects(net.start(start), { code: 'UNSUPPORTED' });
      const capture = mode === 'metadata' ? undefined : await net.start(start);
      patch('false', 422);
      const metadata = await app.network();
      assert.equal(metadata.requests[0]?.status, 422);
      assert(!JSON.stringify(metadata).includes(origin));
      await app.network('clear');
      assert.equal((await app.network()).requests.length, 0);
      if (!capture) return assert.equal(reads(), 0);

      const row = await net.wait({ since: capture.cursor, status: 422 });
      const data = await net.get(row.ref, { include: ['request', 'response', 'headers', 'timing'] });
      const { cursor } = await net.list();
      if (mode === 'headers') {
        assert.deepEqual(data.request, { state: 'notRequested' });
        assert.deepEqual(data.response, { state: 'notRequested' });
        assert.deepEqual(data.sections.query, [{ name: 'page', value: '3' }]);
        assert.equal(data.sections.headers?.request.length, 1);
        assert.equal(data.sections.headers?.response.length, 1);
        await assert.rejects(net.get(row.ref, { section: 'response', select: '/error' }), { code: 'SECURE' });
        patch(false, 200, true);
        const last = await net.wait({ since: cursor, status: 200 });
        const redirected = await net.get(last.ref, { include: ['headers'] });
        assert.equal(redirected.response.state, 'denied');
        assert.deepEqual(redirected.sections.headers?.response, []);
        assert.equal(reads(), 0);
      } else {
        assert.equal(data.sections.request?.body?.[0]?.value, 'false');
        assert.equal(data.sections.response?.body?.[0]?.value, 'invalid');
        patch(false, 200);
        const last = await net.wait({ since: cursor, status: 200 });
        const field = await net.get(last.ref, { section: 'response', select: '/important' });
        assert.deepEqual(field.sections.response?.body, [{ pointer: '/important', value: false }]);
        assert.deepEqual((await net.waterfall()).rows.map(r => r.status), [422, 200]);
      }
      await net.stop();
      await net.clear({ details: true });
      await assert.rejects(net.get(row.ref), { code: 'STALE_REF' });
    });
  }
}

test('updates sees the Embedded protocol even when the bound context cannot access inspector data', async t => {
  const { app, root } = await runtime(t, 'ios', 'details');
  const { targetId } = await app.status();
  process.env.RNBOX_NO_UPDATE_CHECK = '1';
  process.env.RNBOX_CONTEXT = await bind({ project: root, targetId, networkInspector: false });
  assert.equal((await cli(root, ['status'])).result.networkInspector, undefined);
  const { result } = await cli(root, ['updates', '--connected']);
  assert.deepEqual(result.bridge, { mode: 'embedded', protocol: 5, supported: 5, state: 'compatible' });
});

test('CLI and SDK share one recording only within the bound context', async t => {
  const { app, root, patch } = await runtime(t, 'android', 'details');
  const { targetId } = await app.status();
  process.env.RNBOX_NO_UPDATE_CHECK = '1';
  const owner = await bind({ project: root, targetId });
  const other = await bind({ project: root, targetId });
  process.env.RNBOX_CONTEXT = owner;
  const bound = await connect({ project: root });
  t.after(() => bound.close());
  const net = bound.networkInspector;
  const { result: { cursor } } = await cli(root, ['network', 'start', '--capture', 'details', '--policy', 'relay']);
  assert.equal(typeof cursor, 'string');
  patch('false', 422);
  const row = await net.wait({ since: cursor, method: 'PATCH', status: 422 });
  const { result } = await cli(root, ['network', 'get', row.ref, '--payload', '--select', '/important']);
  assert.deepEqual(result, await net.get(row.ref, { section: 'request', select: '/important' }));
  assert.deepEqual(result.sections.request?.body, [{ pointer: '/important', value: 'false' }]);
  process.env.RNBOX_CONTEXT = other;
  for (const args of [['get', row.ref], ['stop'], ['clear', '--details']]) {
    const denial = await cli(root, ['network', ...args], 1);
    assert.equal(denial.code, 'SESSION_BUSY');
    assert.equal(denial.outcome, 'rejected');
  }
  process.env.RNBOX_CONTEXT = owner;
  const next = await net.list();
  patch(false, 200);
  const success = await cli(root, ['network', 'wait', '--since', next.cursor, '--status', '200']);
  const selected = await net.get(success.result.ref, { section: 'response', select: '/important' });
  assert.deepEqual(selected.sections.response?.body, [{ pointer: '/important', value: false }]);
  const graph = await cli(root, ['network', 'waterfall', '--since', cursor]);
  assert.deepEqual(graph.result, await net.waterfall({ since: cursor }));
  await cli(root, ['network', 'stop']);
  await net.clear({ details: true });
  assert.equal((await cli(root, ['network', 'get', row.ref], 1)).code, 'STALE_REF');
});
