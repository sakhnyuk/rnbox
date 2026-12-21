import assert from 'node:assert/strict';
import { linkSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { networkPolicy, type NetworkPolicy } from '@rnbox/client';
import { hello } from '@rnbox/client/embedded';
import { analyzeEmbedded, planEmbedded } from '../src/embedded-setup/index.js';
import { prepare } from '../src/embedded-setup/changes.js';
import { readNetwork } from '../src/embedded-setup/network.js';
import { networkFixture, policyVectors, relayPolicy } from './emb-contract-network-fixture.js';
import { fixture, openStepProject } from './emb-setup-fixture.js';

const load = createRequire(import.meta.url);
const base = '.rnbox/embedded/';
const factories = ['body', 'history', 'inspector', 'policy', 'stack', 'wire'].map(s => 'network-' + s);
type Platform = 'android' | 'ios';

function maximum(platform: Platform, transport = false) {
  const profile = relayPolicy(platform);
  const route = profile.routes[0]!;
  if (transport) Object.assign(route, { extensions: ['transport'] });
  route.response.headers = [];
  route.query = ['filter', 'order', '0'.repeat(64), '00000000-0000-4000-8000-000000000000'];
  route.request.pointers = [];
  const page = '/' + Array(7).fill('a'.repeat(63)).join('/');
  route.response.pointers = Array.from({ length: 64 }, (_, i) => page + '/' + i);
  // Fill the last pointer exactly, including JSON quotes and commas.
  for (let j = 0; j < 63; j++) {
    if (Buffer.byteLength(JSON.stringify(profile)) + 60 >= 32768) break;
    route.response.pointers[j] += 'b'.repeat(60);
  }
  const left = 32768 - Buffer.byteLength(JSON.stringify(profile));
  route.response.pointers[63] += 'c'.repeat(left);
  assert.equal(Buffer.byteLength(JSON.stringify(profile)), 32768);
  return networkPolicy.parse(profile);
}

test('local policy files enforce the shared schema, exact JSON, file type and both byte budgets', t => {
  const { root, file } = fixture(t);
  const path = join(root, 'input');
  const reject = () => assert.throws(() => readNetwork(path), { code: 'INVALID_NETWORK_POLICY' });
  for (const { allowed, policy } of policyVectors()) {
    file('input', JSON.stringify(policy));
    if (allowed) assert.deepEqual(readNetwork(path).networkInspector, policy);
    else reject();
  }
  const valid = JSON.stringify(maximum('ios'));
  for (const text of [valid.replace('"relay"', '"relayx"'), valid.padEnd(262145),
    valid.replace('"name"', '"n\\u0061me":"old","name"'),
    valid.replace('"query"', '"query":[],"query"'), '{}', '[', '']) {
    file('input', text);
    reject();
  }
  writeFileSync(path, Buffer.from([0xff, 0xfe]));
  reject();
  unlinkSync(path);
  file('original', valid.padEnd(262144));
  symlinkSync(join(root, 'original'), path);
  reject();
  unlinkSync(path);
  linkSync(join(root, 'original'), path);
  reject();
  unlinkSync(path);
  assert.deepEqual(readNetwork(join(root, 'original')).networkInspector, maximum('ios'));
});

function nativeProfile(text: string, platform: Platform) {
  const value = platform === 'ios'
    ? text.match(/NSData \*data = \[@(.*) dataUsingEncoding:/)?.[1]
    : text.match(/unpack\(org.json.JSONObject\((.*)\)\)/)?.[1];
  assert.ok(value);
  return JSON.parse(JSON.parse(value));
}

for (const platform of ['android', 'ios'] as const) {
  test(platform + ' native and Metro profiles stay equal at 32 KiB, scoped to the selected Debug platform',
    { skip: platform === 'ios' && process.platform !== 'darwin' }, async t => {
      const f = fixture(t);
      if (platform === 'ios') {
        openStepProject(f);
        f.file('ios/Pods/Manifest.lock', f.read('ios/Podfile.lock'));
      }
      const project = realpathSync(f.root);
      const { config } = networkFixture(platform, project);
      const { connection, installation } = config;
      const profile = maximum(platform);
      installation.policy.networkInspector = profile;
      const report = await analyzeEmbedded({ project });
      assert.throws(() => planEmbedded(report, { platform, operations: ['inspect'], networkInspector: profile }));
      const plan = planEmbedded(report, { platform, operations: ['network'], networkInspector: profile });
      const { changes, digest } = await prepare(project, plan, connection.port, undefined, config);
      assert.equal((await prepare(project, plan, connection.port)).digest, digest);
      // @ts-expect-error A mismatched config coming from disk must fail at runtime too.
      await assert.rejects(prepare(project, plan, connection.port, undefined, { ...config, version: 4 }));
      const wrong = structuredClone(config);
      wrong.installation.policy.networkInspector.routes[0]!.query.reverse();
      await assert.rejects(prepare(project, plan, connection.port, undefined, wrong));
      for (const { path, after } of changes) {
        const privateFile = /\/RNBoxConnection\.(kt|h)$/.test(path);
        for (const key of [connection.token, connection.serverToken, installation.installationId])
          assert.equal(after.includes(key), privateFile);
        if (privateFile) {
          assert.deepEqual(nativeProfile(after, platform), profile);
          if (platform === 'ios') assert.match(after, /^#if DEBUG[\s\S]*@"version": @5/);
          else assert.match(after, /const val version = 5/);
        }
        f.file(path, after);
      }
      assert.deepEqual(changes.filter(c => c.path.endsWith('.cjs')).map(c => c.path).sort(),
        ['worker', 'runtime', 'events', 'babel', 'metro', 'devtools', ...factories].map(s => base + s + '.cjs').sort());
      assert.equal(f.read(base + 'probe.js'), '// No bridge for this platform.\n');
      f.file(plan.adapter!.js.transformer, 'exports.transform = args => args; exports.getCacheKey = () => "base";');
      const worker = load(join(project, base + 'worker.cjs'));
      const cache = () => worker.getCacheKey({ projectRoot: project });
      const key = cache();
      for (const name of ['worker', ...factories]) {
        const path = base + name + '.cjs';
        const before = f.read(path);
        f.file(path, before + '\n');
        assert.notEqual(cache(), key);
        f.file(path, before);
      }
      const transform = (os: Platform, dev: boolean) => worker.transform({ filename: 'node_modules/react-native/src/setup-env.js',
        src: 'void 0;', options: { projectRoot: project, dev, platform: os } }).src;
      assert.equal(transform(platform, false), 'void 0;');
      assert.equal(transform(platform === 'ios' ? 'android' : 'ios', true), 'void 0;');
      const start = transform(platform, true);
      for (const secret of [connection.token, connection.serverToken, installation.installationId, project])
        assert(!start.includes(secret));
      const handshake = async (networkInspector: NetworkPolicy) => {
        class XHR extends EventTarget {
          open() {}
          setRequestHeader() {}
          send() {}
        }
        let socket: Socket;
        class Socket {
          static OPEN = 1;
          readyState = 1;
          frame = '';
          constructor() { socket = this; }
          send(frame: string) { this.frame = frame; }
          onmessage!: (e: { data: string }) => Promise<void>;
        }
        const { runtime } = networkFixture(platform).hello;
        const bridge = { ...installation, ...connection, runtime, version: 5, capabilities: [],
          policy: { ...installation.policy, networkInspector } };
        const NativeModules = { RNBoxDevToolsBridge: bridge };
        const context = createContext({
          XMLHttpRequest: XHR, WebSocket: Socket, performance, setTimeout() {}, clearTimeout() {},
          require: () => ({ default: NativeModules, NativeModules, Platform: { OS: platform } }),
        });
        runInContext(start, context);
        runInContext('(function(){' + f.read(base + 'probe.' + platform + '.js') + '})()', context);
        await socket!.onmessage({ data: JSON.stringify({ version: 5, serverToken: connection.serverToken }) });
        return hello.parse(JSON.parse(socket!.frame));
      };
      const ready = await handshake({ routes: profile.routes, name: profile.name });
      assert.equal(ready.networkInspector?.policy, profile.name);
      assert.deepEqual(ready.policy.networkInspector, profile);
      assert.equal((await handshake(wrong.installation.policy.networkInspector)).networkInspector, undefined);
    });
}

for (const platform of ['android', 'ios'] as const) {
  test(platform + ' transport worker carries the complete profile and keys the selected helpers', async t => {
    const f = fixture(t);
    const project = realpathSync(f.root);
    const profile = maximum(platform, true);
    f.file('policy', JSON.stringify(profile));
    assert.deepEqual(readNetwork(join(project, 'policy')).networkInspector, profile);
    f.file('policy', JSON.stringify({ ...profile, name: profile.name + 'x' }));
    assert.throws(() => readNetwork(join(project, 'policy')), { code: 'INVALID_NETWORK_POLICY' });
    const { config } = networkFixture(platform, project);
    const { installation } = config;
    const plan = planEmbedded(await analyzeEmbedded({ project }), { platform, operations: ['network'], networkInspector: profile });
    assert(plan.adapter);
    const { jsChanges } = load('../../src/devtools/embedded.cjs');
    const changes = await jsChanges({ project, adapter: plan.adapter, installation: { ...installation, policy: plan.adapter.policy } });
    for (const { path, after } of changes) f.file(path, after);
    const worker = load(join(project, base + 'worker.cjs'));
    const text = f.read(base + 'worker.cjs');
    assert(text.includes(JSON.stringify(profile)));
    assert(text.includes('"version":5'));
    assert(!text.includes('network-correlation') && !text.includes('fiber'));
    const upstream = plan.adapter.js.transformer;
    f.file(upstream, 'exports.transform = args => args; exports.getCacheKey = () => "base";');
    const cache = () => worker.getCacheKey({ projectRoot: project });
    const key = cache();
    for (const name of ['worker', 'network-trace', 'network-trace-wire', 'network-transforms']) {
      const path = base + name + '.cjs';
      const before = f.read(path);
      f.file(path, before + '\n');
      assert.notEqual(cache(), key);
      f.file(path, before);
    }
    load(join(project, upstream)).getCacheKey = () => 'changed';
    assert.notEqual(cache(), key);
    const transform = (os: Platform, dev: boolean) => worker.transform({ filename: 'node_modules/react-native/src/setup-env.js',
      src: 'void 0;', options: { projectRoot: project, dev, platform: os } }).src;
    assert.equal(transform(platform, false), 'void 0;');
    assert.equal(transform(platform === 'ios' ? 'android' : 'ios', true), 'void 0;');
    assert(transform(platform, true).includes('network-trace-wire'));
    assert.equal(f.read(base + 'probe.js'), '// No bridge for this platform.\n');
  });
}
