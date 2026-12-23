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
