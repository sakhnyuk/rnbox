import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expoFixture } from './expo-setup-fixture.js';

const load = createRequire(import.meta.url);
for (const platform of ['android', 'ios']) test('Expo transformer preserves Router and scopes probe to ' + platform, t => {
  const { root: projectRoot, read, file } = expoFixture(t);
  const worker = join(projectRoot, '.rnbox/embedded/worker.cjs');
  file('.rnbox/embedded/worker.cjs', 'module.exports = {}');
  const api = load('../../src/devtools/expo-embedded.cjs').scoped(worker, {
    platform, files: ['metro', 'expo-embedded'], policy: { capabilities: ['inspect'] },
  });
  const config = { serializer: { customSerializer() {} }, transformer: {
    babelTransformerPath: join(projectRoot, 'node_modules/@expo/metro-config/babel-transformer.js'), extra: 1 } };
  const result = api.withDevTools(config, { projectRoot });
  assert.equal(result.serializer, config.serializer);
  assert.equal(result.transformer.babelTransformerPath, worker);
  assert.equal(result.transformer.extra, 1);
  assert.equal(api.withDevTools(result, { projectRoot }), result);
  assert.match(api.getCacheKey({ projectRoot }), /^[a-f0-9]{64}$/);
  const filename = join(projectRoot, 'node_modules/expo-router/entry.js');
  const src = read('node_modules/expo-router/entry.js');
  const options = { projectRoot, platform, dev: true };
  const transformed = api.transform({ filename, src, options });
  assert.ok(transformed.src.startsWith(src));
  assert.equal(transformed.src.split('.rnbox/embedded/probe').length, 2);
  assert.equal(api.transform(transformed).src, transformed.src);
  for (const other of [{ dev: false }, { platform: 'web' }, { platform: platform === 'ios' ? 'android' : 'ios' },
    { customTransformOptions: { environment: 'react-server' } }]) {
    const input = { filename, src, options: { ...options, ...other } };
    assert.equal(api.transform(input), input);
  }
  assert.equal(api.transform({ filename: filename + '.bak', src, options }).src, src);
  assert.equal(read('node_modules/expo-router/entry.js'), src);
});

test('installed worker wraps the transformer selected by the project in Metro workers too', async t => {
  const { root: projectRoot, file } = expoFixture(t);
  const worker = join(projectRoot, '.rnbox/embedded/worker.cjs');
  file('.rnbox/embedded/worker.cjs', 'module.exports = {}');
  // Metro does not require getCacheKey. Resolve a package name like Metro does.
  file('node_modules/custom-transformer/index.js', 'exports.transform = args => ({ ...args, custom: true });');
  const scope = { platform: 'ios', entry: 'src/main.tsx', files: ['metro', 'expo-embedded'], policy: { capabilities: ['inspect'] } };
  const create = () => load('../../src/devtools/expo-embedded.cjs').scoped(worker, scope);
  const config = { transformer: { babelTransformerPath: 'custom-transformer' } };
  const wrapped = create().withDevTools(config, { projectRoot });
  assert.equal(wrapped.transformer.babelTransformerPath, worker);
  assert.equal(config.transformer.babelTransformerPath, 'custom-transformer');
  for (const input of [Promise.resolve(config), () => config, async () => config]) {
    let result = create().withDevTools(input, { projectRoot });
    if (typeof result === 'function') result = result({});
    assert.equal((await result).transformer.babelTransformerPath, worker);
  }
  // A fresh instance has only the environment, like a forked Metro worker.
  const api = create();
  const key = api.getCacheKey({ projectRoot });
  assert.match(key, /^[a-f0-9]{64}$/);
  const options = { projectRoot, platform: 'ios', dev: true };
  const entry = api.transform({ filename: 'src/main.tsx', src: 'start();', options });
  assert.equal(entry.custom, true);
  assert.equal(entry.src, "start();\nif (__DEV__) require('../.rnbox/embedded/probe.ios.js');\n");
  const other = api.transform({ filename: 'messages.po', src: 'msgid', options });
  assert.deepEqual([other.custom, other.src], [true, 'msgid']);
  assert.equal(api.transform({ filename: 'src/main.tsx', src: 'start();', options: { ...options, dev: false } }).src, 'start();');
  file('node_modules/custom-transformer/index.js', 'exports.transform = args => args;');
  assert.notEqual(api.getCacheKey({ projectRoot }), key);
});

test('root entry loads the probe from the project directory', t => {
  const { root: projectRoot } = expoFixture(t);
  const api = load('../../src/devtools/expo-embedded.cjs').scoped(join(projectRoot, 'worker.cjs'), {
    platform: 'ios', entry: 'index.ts', files: ['metro', 'expo-embedded'], policy: { capabilities: ['inspect'] },
  });
  const { src } = api.transform({ filename: 'index.ts', src: '', options: { projectRoot, platform: 'ios', dev: true } });
  assert.equal(src, "\nif (__DEV__) require('./.rnbox/embedded/probe.ios.js');\n");
});
