import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { nativeModule, nativeSummary } from '../src/build/native.js';
import { helloSchema } from '../src/protocol.js';

for (const platform of ['android', 'ios'] as const) {
  test(platform + ' accepts manual and generated v1 hello with a canonical SHA-256', () => {
    const frame = readFileSync(new URL('../../examples/' + platform + '.jsonl', import.meta.url), 'utf8');
    const hello = JSON.parse(frame.split('\n')[0]!);
    assert.deepEqual(helloSchema.parse(hello), hello);
    const key = '0123456789abcdef'.repeat(4);
    const generated = { ...hello, buildKey: key };
    assert.deepEqual(helloSchema.parse(generated), generated);
    for (const buildKey of [null, 42, '', key.toUpperCase(), key.slice(1), key + '0', key + '\n', 'x'.repeat(64)]) {
      assert.equal(helloSchema.safeParse({ ...hello, buildKey }).success, false);
    }
    assert.equal(helloSchema.safeParse({ ...generated, extra: true }).success, false);
  });
}

test('native metadata uses relocatable paths and a path-free report for a paired profile', () => {
  const root = '/arbitrary/project';
  const nitro = 'react-native-nitro-modules';
  const mmkv = 'react-native-mmkv';
  const dir = root + '/node_modules/' + mmkv;
  const peer = root + '/node_modules/' + nitro;
  const native = {
    [nitro]: nativeModule(root, peer, 'android', { sourceDir: peer + '/android' }, '0.37.2', { name: 'NitroModulesSpec' }, []),
    [mmkv]: nativeModule(root, dir, 'android', { sourceDir: dir + '/android',
      cmakeListsPath: dir + '/android/build/generated/CMakeLists.txt' }, '4.3.2', null, [nitro]),
  };
  assert.equal(native[mmkv].android?.cmakeListsPath, 'node_modules/' + mmkv + '/android/build/generated/CMakeLists.txt');
  assert.equal(nativeModule(root, dir, 'ios', { podspecPath: dir + '/Example.podspec' }, '4.3.2', null, [nitro])
    .ios?.podspecPath, 'node_modules/' + mmkv + '/Example.podspec');
  assert.deepEqual(nativeSummary(native), {
    [nitro]: { version: '0.37.2', requires: [], codegen: 'NitroModulesSpec' },
    [mmkv]: { version: '4.3.2', requires: [nitro], codegen: null },
  });
});
