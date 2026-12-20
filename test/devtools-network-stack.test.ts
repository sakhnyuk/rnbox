import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const load = createRequire(import.meta.url);
const factory = load(resolve('src/devtools/network-stack.cjs'));
const { location } = load(resolve('src/devtools/network-wire.cjs'))({}, {});

test('Hermes locations select project frames before truncation and stay bound to one map', () => {
  const url = 'http://127.0.0.1:8081/index.bundle?platform=ios';
  const map = {url, files: ['src/client.ts', 'src/Editor.tsx', 'node_modules/foo/index.js'],
    lines: { 20:[[0,0,12,1],[8,0,12,2]], 21:[[0,1,70,0]], 22:[[0,2,90,0]], 23:[[0,0,13,0],[8]] }};
  const frame = (line: number, source = url) => '    at PRIVATE (' + source + ':' + line + ':9)';
  const stack = ['Error: PRIVATE', ...Array(20).fill(frame(1)), frame(22), frame(23),
    frame(20, url + '&modulesOnly=true'), frame(20), ...Array(20).fill(frame(21))].join('\n');
  const create = runInNewContext('(' + factory + ')', {Error: class { stack = stack; }});
  const global: any = { __RNBoxNetworkMap: map };
  const initiator = create(global, location);
  const source = {file: 'src/client.ts', line: 12, column: 3};
  const result = JSON.parse(JSON.stringify(initiator(source)));
  assert.equal(result.frames.length, 8);
  assert.deepEqual(result.frames[0], source);
  assert.deepEqual(result.frames[1], {file:'src/Editor.tsx',line:70,column:1});
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|http|node_modules/);
  global.__RNBoxNetworkMap = { ...map };
  assert.deepEqual(JSON.parse(JSON.stringify(initiator(source))), {source,reason:'staleMap'});
  assert.equal(initiator({...source,file:'../PRIVATE'}).source, undefined);
});
