import assert from 'node:assert/strict';
import test from 'node:test';
import { VersionedMaps } from '../src/diagnostics-js/maps.js';
import { type JSSignal } from '../src/diagnostics-protocol.js';

test('symbolication honors exact bundle, line, column, and eviction without falling back to latest', () => {
  const maps = new VersionedMaps();
  const a = '0123456789abcdef', b = 'fedcba9876543210';
  const part = {file: 'src/App.tsx', offset: 12, lines: 3, mappings: 'AAAA;EACC'};
  const event: JSSignal = {source: 'js', stage: 'runtime', code: 'JS_EXCEPTION', bundleId: a,
    frames: [{line: 12, column: 0}, {line: 13, column: 0}, {line: 14, column: 1},
      {line: 14, column: 2}, {line: 15, column: 0}, {line: 16, column: 0}]};
  maps.remember(a, [part]);
  maps.remember(b, [{...part, file: 'other.tsx'}]);
  assert.deepEqual(maps.lookup(event), [
    {file: part.file, line: 1, column: 1}, {file: part.file, line: 2, column: 2},
  ]);
  assert.equal(maps.lookup({...event, bundleId: b})[0]?.file, 'other.tsx');
  for (let i = 0; i < 128; i++) maps.remember(i.toString(16).padStart(16, '0'), [part]);
  assert.deepEqual(maps.lookup(event), []);
});
