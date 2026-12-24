import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';

const locations = createRequire(import.meta.url)(resolve('src/devtools/embedded-locations.cjs'));

test('Hermes retains the direct application site and up to eight callers from one bundle', () => {
  const url = 'http://127.0.0.1:8081/index.bundle?platform=ios';
  const revision = randomUUID();
  const map = locations({ url, revision, files: ['src/client.ts', 'src/Editor.tsx'], ranges: [[20,22]],
    lines: { 20: [50, [[0,0,12,1],[8,0,12,3]]], 21: [50, [[0,1,70,1]]] } }, () => {});
  const frame = (line: number, source = url) => '    at PRIVATE (' + source + ':' + line + ':9)';
  const stack = ['Error: PRIVATE', ...Array(20).fill(frame(1)), frame(21, url + '&modulesOnly=true'),
    frame(20), ...Array(20).fill(frame(21))].join('\n');
  const result = map.lookup(revision, stack);
  assert.deepEqual(result.source, { file: 'src/client.ts', line: 12, column: 3 });
  assert.equal(result.frames.length, 8);
  assert.deepEqual(result.frames[0], { file: 'src/Editor.tsx', line: 70, column: 1 });
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|http|node_modules/);
  assert.deepEqual(map.lookup(revision, ['Error', frame(22), frame(21)].join('\n')), { reason: 'noFrames' });
  assert.deepEqual(map.lookup(randomUUID(), stack), { reason: 'staleMap' });
  map.invalidate();
  assert.deepEqual(map.lookup(revision, stack), { reason: 'staleMap' });
});
