import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { temp } from './fixture.js';

const load = createRequire(resolve('metro.cjs'));
const { withRNBox } = load('./metro.cjs');

test('import, config evaluation and an offline export never start a server', () => {
  execFileSync(process.execPath, ['--input-type=commonjs', '-e', `
    const assert = require('node:assert/strict');
    require('node:net').Server.prototype.listen = () => assert.fail('unexpected listener');
    const { withRNBox } = require('./metro.cjs');
    const file = require.resolve('./metro.cjs');
    const config = withRNBox({ projectRoot: process.cwd(), transformerPath: file,
      transformer: { babelTransformerPath: file }, serializer: { customSerializer: () => 'offline' } });
    config.server.enhanceMiddleware(() => {});
    config.serializer.customSerializer('entry', [], {}, { dev: false }).then(result => {
      assert.equal(result, 'offline');
      assert.equal(require.cache[require.resolve('./dist/src/embedded-cli/metro-host.js')], undefined);
    });
  `], { timeout: 5000 });
});
function project(t: TestContext, name: string) {
  const projectRoot = temp(t);
  mkdirSync(join(projectRoot, 'nested'));
  const babelTransformerPath = join(projectRoot, 'nested', 'babel.cjs');
  const transformerPath = join(projectRoot, 'worker.cjs');
  writeFileSync(babelTransformerPath, "exports.transform = a => ({ ...a, name: '" + name + "' });");
  writeFileSync(transformerPath, `
    exports.transform = async (config, projectRoot, filename, src, options) => {
      await new Promise(resolve => setImmediate(resolve));
      if (config.rnbox) throw Error('Unexpected adapter options');
      return require(config.babelTransformerPath).transform({
        src, filename, options: { projectRoot, ...options }, plugins: ['existing']
      });
    };
  `);
  const original = {
    projectRoot, transformerPath, resolver: { resolveRequest() {} },
    transformer: { babelTransformerPath, getTransformOptions() {} },
    serializer: { customSerializer: (...args: unknown[]) => args },
  };
  const wrapped = withRNBox(original);
  const worker = load(wrapped.transformerPath);
  const key = () => worker.getCacheKey(wrapped.transformer, { projectRoot });
  const transform = (filename: string, src: string, options: object = {}) =>
    worker.transform(wrapped.transformer, projectRoot, filename, src,
      { dev: true, platform: 'ios', type: 'module', ...options });
  return { original, wrapped, key, transform };
}

test('final config wraps once across functions, promises and concurrent nested workers', async t => {
  const a = project(t, 'A'), b = project(t, 'B');
  assert.equal(withRNBox(a.wrapped), a.wrapped);
  assert.equal(a.wrapped.transformerPath, b.wrapped.transformerPath);
  assert.equal(a.original.resolver, a.wrapped.resolver);
  assert.equal(a.original.transformer.getTransformOptions, a.wrapped.transformer.getTransformOptions);
  assert.notEqual(a.original.transformerPath, a.wrapped.transformerPath);
  const owner = {};
  const factory = withRNBox(function (this: object, base: unknown) {
    assert.equal(this, owner);
    return base;
  });
  assert.equal(factory.call(owner, a.original).transformerPath, a.wrapped.transformerPath);
  assert.equal((await factory.call(owner, Promise.resolve(b.original))).projectRoot, b.original.projectRoot);
  const results = await Promise.all([a, b, a].map(p => p.transform('Root.tsx', 'original')));
  assert.deepEqual(results.map(r => r.name), ['A', 'B', 'A']);
  assert.equal(results[0].plugins[0], 'existing');
  assert.equal(results[0].plugins.length, 2);
  const before = a.key();
  assert.notEqual(before, b.key());
  writeFileSync(a.original.transformer.babelTransformerPath, 'exports.transform = args => args;');
  assert.notEqual(before, a.key());
});

test('client transforms and serializer keep production, scripts, web and server graphs clean', async t => {
  const { transform, wrapped } = project(t, 'A');
  const path = 'node_modules/react-native/src/setup-env.js';
  const src = "require('./private/setup/setUpDefaultReactNativeEnvironment').default();";
  for (const options of [{ dev: false }, { platform: 'web' }, { type: 'script' },
    ...['node', 'react-server', 'unknown'].map(environment => ({ customTransformOptions: { environment } }))]) {
    const result = await transform(path, src, options);
    assert.equal(result.src, src);
    assert.deepEqual(result.plugins, ['existing']);
  }
  const graph = { transformOptions: { dev: true, platform: 'web' } };
  const args = ['entry', [], graph, { dev: true, runModule: true }];
  assert.deepEqual(await wrapped.serializer.customSerializer(...args), args);
  const active = await transform(path, src, { platform: 'android' });
  assert(active.src.indexOf('.install(') < active.src.indexOf(src));
  assert(active.src.indexOf('.start(') > active.src.indexOf(src));
  assert(active.src.includes(createHash('sha256').update(wrapped.projectRoot).digest('hex')));
});

test('Metro composes the existing server enhancer once and preserves ordinary requests', t => {
  const { original } = project(t, 'A');
  const server = {}, receiver = {};
  let calls = 0;
  const config = withRNBox({ ...original, server: {
    port: 8181,
    enhanceMiddleware(this: unknown, middleware: Function, argument: unknown) {
      assert.equal(this, receiver);
      assert.equal(argument, server);
      calls++;
      return function (this: unknown, ...args: unknown[]) { return middleware.apply(this, args); };
    },
  } });
  assert.equal(config.server.port, 8181);
  const handler = config.server.enhanceMiddleware.call(receiver, function (this: unknown, ...args: unknown[]) {
    assert.equal(this, receiver);
    return args;
  }, server);
  for (const url of ['/status', '/index.bundle?dev=true', '/__rnbox/v7-extra']) {
    const args = [{ url }, {}, () => {}];
    assert.deepEqual(handler.apply(receiver, args), args);
  }
  assert.equal(calls, 1);
});

test('nonempty HMR invalidates before injection, including a failing update', async t => {
  const { transform } = project(t, 'A');
  const src = 'update.added.forEach(inject);\n  update.modified.forEach(inject);';
  const result = await transform('node_modules/metro-runtime/src/modules/HMRClient.js', src);
  const calls: string[] = [];
  const run = (added: unknown[], modified: unknown[], deleted: unknown[]) => runInNewContext(result.src, {
    update: { added, modified, deleted },
    __RNBoxDevTools: { invalidateMap() { calls.push('invalid'); } },
    inject(item: string) { calls.push(item); if (item === 'fail') throw Error('failed injection'); },
  });
  run([], [], []);
  run(['new'], ['edit'], []);
  run([], [], [1]);
  assert.throws(() => run([], ['fail'], []), /failed injection/);
  assert.deepEqual(calls, ['invalid', 'new', 'edit', 'invalid', 'invalid', 'fail']);
});

test('instrumented app code can run when an auxiliary graph omits native setup', () => {
  const code = load('@babel/core').transformSync('async function read() { return fetch("path"); } read();', {
    filename: resolve('App.js'), configFile: false, babelrc: false,
    plugins: [[load('./src/devtools/babel.cjs'), { projectRoot: process.cwd(), optional: true }]],
  }).code;
  return runInNewContext(code, { fetch: (value: string) => value }).then((v: string) => assert.equal(v, 'path'));
});

test('the stock worker resolves beside Metro under an isolated React Native installation', t => {
  const { original } = project(t, 'nested');
  let dir = original.projectRoot;
  for (const name of ['@react-native/metro-config', 'metro-config', 'metro', 'metro-transform-worker']) {
    dir = join(dir, 'node_modules', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index.js'), 'module.exports = {};');
  }
  const result = withRNBox({ ...original, transformerPath: 'metro-transform-worker' });
  assert.equal(result.transformer.rnbox.upstream, join(dir, 'index.js'));
});
