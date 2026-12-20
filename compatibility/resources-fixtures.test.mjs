import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transformSync } from '@babel/core';
import { generate, copies } from './resources/fixtures.mjs';
import { origin } from './resources/http.mjs';

test('fresh independent copies share a key and reject stale inputs, links or wrong installed versions', t => {
  const base = mkdtempSync(join(tmpdir(), 'resources-'));
  t.after(() => rmSync(base, { recursive: true }));
  const source = join(base, 'src');
  const out = join(base, 'out');
  mkdirSync(join(source, 'scripts'), { recursive: true });
  const deps = { 'react-native': '0.88.2', 'react-native-mmkv': '4.3.2', 'react-native-nitro-modules': '0.37.2',
    '@react-native-async-storage/async-storage': '2.2.0' };
  writeFileSync(join(source, 'scripts/generate.mjs'), `
    import { mkdirSync, writeFileSync } from 'node:fs';
    const root = process.argv[process.argv.indexOf('--out') + 1];
    const dependencies = ${JSON.stringify(deps)};
    const packages = Object.fromEntries(Object.entries(dependencies).map(([k, version]) => ['node_modules/'+k, {version}]));
    mkdirSync(root);
    writeFileSync(root+'/.playground-generated.json', '{}');
    writeFileSync(root+'/App.tsx', '');
    writeFileSync(root+'/package.json', JSON.stringify({dependencies}));
    writeFileSync(root+'/package-lock.json', JSON.stringify({packages}));
  `);
  assert.throws(() => generate(source, join(source, 'out'), 'storage'), /UNSAFE_DESTINATION/);
  assert.throws(() => generate(source, out, 'storage', 2));
  const hash = generate(source, out, 'storage');
  assert.throws(() => generate(source, out, 'storage'), /UNSAFE_DESTINATION/);
  for (let i = 1; i <= 3; i++) {
    for (const [name, version] of Object.entries(deps)) {
      const dir = join(out, String(i), 'node_modules', name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version }));
    }
  }
  const fixture = copies(out);
  assert.equal(fixture.hash, hash);
  assert.equal(fixture.roots.length, 3);
  const app = readFileSync(join(out, '1/App.tsx'), 'utf8');
  assert.ok(app.includes(fixture.nonce) && app.includes("require('react-native-mmkv')"));
  assert.doesNotMatch(app, /addOnValueChangedListener|deleteMMKV|removeStorage|LAB_FACTORY|LAB_FILES/);
  transformSync(app, { plugins: ['@babel/plugin-transform-react-jsx'] });
  symlinkSync(source, join(out, '1/link'));
  assert.throws(() => copies(out), /UNSAFE_INPUT/);
  rmSync(join(out, '1/link'));
  writeFileSync(join(out, '3/node_modules/react-native/package.json'), '{}');
  assert.throws(() => copies(out), /LOCK_MISMATCH/);
  writeFileSync(join(out, '2/App.tsx'), 'changed');
  assert.throws(() => copies(out), /INPUT_CHANGED/);
});

test('HTTP probe only echoes a synthetic cookie supplied by the client and counts cache misses independently', async t => {
  const nonce = '1234567890abcdef';
  const lab = await origin(nonce);
  t.after(() => lab.close());
  const base = 'http://127.0.0.1:' + lab.port + '/' + nonce;
  const get = (path, cookie = '') => fetch(base + path, { headers: { cookie } });
  const set = await get('/jar/v2');
  const cookie = set.headers.get('set-cookie').split(';')[0];
  assert.equal(await (await get('/jar/read')).text(), 'empty');
  assert.equal(await (await get('/jar/read', 'extra=private; ' + cookie)).text(), 'v2');
  assert.equal(await (await get('/jar/read', 'lab' + nonce + '=private')).text(), 'unexpected');
  assert.match((await get('/jar/clear')).headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await get('/jar/private')).status, 404);
  assert.equal(await (await get('/cache', cookie)).text(), 'v1');
  assert.equal(await (await get('/cache')).text(), 'v2');
  assert.deepEqual(lab.counters, { hits: 2, reads: 3 });
});
