import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { temp } from './fixture.js';

const load = createRequire(resolve('metro.cjs'));
const { embed } = load('./src/devtools/embedded-map.cjs');
const provider = load('./src/devtools/embedded-locations.cjs');
const sourceUrl = 'http://localhost:8081/start.android.bundle?dev=true';
const frame = (line: number, column = 1) => '\n    at call (' + sourceUrl + ':' + line + ':' + column + ')';
function bundle(t: TestContext, count: number) {
  const projectRoot = temp(t);
  const entry = join(projectRoot, 'entry.ts');
  const client = join(projectRoot, 'client.ts');
  const link = join(projectRoot, 'escape.ts');
  writeFileSync(entry, 'private source');
  writeFileSync(client, '');
  symlinkSync(entry, link);
  const createModuleId = (path: string) => path === entry ? 9 : path === client ? 'http' : 'escape';
  const dependencies = new Map();
  const add = (path: string, n: number) => {
    const code = '__d(function(){\n' + 'send(123);\n'.repeat(n) + '});';
    const map = Array.from({ length: n }, (_, i) => [[i + 2, 0, i + 10, 3], [i + 2, 6]]).flat();
    dependencies.set(path, { path, output: [{ type: 'js/module', data: { code, lineCount: n + 2, map } }] });
    return code.replace('});', '},' + JSON.stringify(createModuleId(path)) + ',[]);');
  };
  const marker = '"RNBOX_EMBEDDED_LOCATIONS_V6"';
  const code = [marker, '// custom prefix', add(client, count), add(link, 1), add(entry, 1)].join('\n');
  const run = (value = code) => embed(value, { dependencies }, { projectRoot, sourceUrl, createModuleId });
  const table = JSON.parse(run().split('\n')[0]);
  return { table, code, run };
}

test('final module positions, exact URL, revision and unmapped columns constrain every lookup', t => {
  const { table, run, code } = bundle(t, 1);
  assert.deepEqual(table.files, ['client.ts', 'entry.ts']);
  assert(!JSON.stringify(table).includes('private source'));
  let changes = 0;
  const map = provider(table, () => changes++);
  const revision = map.revision();
  const stack = 'Error' + frame(4) + frame(10).repeat(12);
  const hit = map.lookup(revision, stack);
  assert.deepEqual(hit.source, { file: 'client.ts', line: 10, column: 4 });
  assert.equal(hit.frames.length, 8);
  assert.equal(hit.frames[0].file, 'entry.ts');
  assert.deepEqual(map.lookup(revision, 'Error' + frame(4, 7) + frame(10)), { reason: 'noFrames' });
  assert.deepEqual(map.lookup(revision, 'Error' + frame(4, 300)), { reason: 'noFrames' });
  assert.deepEqual(map.lookup(revision, stack.replaceAll('8081', '8082')), { reason: 'noFrames' });
  const next = JSON.parse(run().split('\n')[0]);
  assert.notEqual(next.revision, revision);
  assert.deepEqual(provider(next, () => {}).lookup(revision, stack), { reason: 'staleMap' });
  const incompatible = code.replaceAll('send(123)', 'moved()');
  assert.equal(run(incompatible), incompatible);
  map.invalidate();
  map.invalidate();
  assert.equal(changes, 1);
  assert.deepEqual(map.lookup(revision, stack), { reason: 'staleMap' });
  assert.deepEqual(provider(undefined, () => {}).lookup(undefined, stack), { reason: 'noMap' });
});

test('large files share a bounded mapping budget without promoting a caller through a gap', t => {
  const { table } = bundle(t, 20000);
  const map = provider(table, () => {});
  const lookup = (text: string) => map.lookup(table.revision, 'Error' + text);
  assert.equal(lookup(frame(4)).source.file, 'client.ts');
  assert.equal(lookup(frame(20009)).source.file, 'entry.ts');
  assert.deepEqual(lookup(frame(15000) + frame(20009)), { reason: 'noFrames' });
  assert(Buffer.byteLength(JSON.stringify(table)) <= 1024 * 1024);
  assert(Object.keys(table.lines).length <= 16000);
});

test('configured custom JS extensions map both the direct request and higher application frames', t => {
  const projectRoot = temp(t);
  mkdirSync(join(projectRoot, 'node_modules'));
  const dependencies = new Map();
  const ids = new Map<string, number>();
  const resolver = { sourceExts: ['js', 'json', 'component', 'api', 'image'], assetExts: ['image', 'icon.component'] };
  const options = { projectRoot, sourceUrl, createModuleId: (path: string) => ids.get(path) };
  const code = ['"RNBOX_EMBEDDED_LOCATIONS_V6"'];
  function add(file: string, type = 'js/module', define = '__d', map: unknown = [[2, 0, 7, 4]]) {
    const path = resolve(projectRoot, file);
    writeFileSync(path, 'private source');
    const id = ids.size;
    ids.set(path, id);
    const factory = define + '(function(){\nsend();\n});';
    dependencies.set(path, { path, output: [{ type, data: { code: factory, map, lineCount: 3 } }] });
    code.push(factory.replace('});', '},' + id + ',[]);'));
    return frame(3 + id * 3);
  }
  const request = add('client.ios.api');
  const caller = add('Login.component');
  const unverified = add('no-map.api', 'js/module', '__d', null);
  const foreign = add('foreign.api', 'js/module', '__d', { sources: ['../private'], names: [], mappings: ';AAAA' });
  add('ambiguous.api');
  const outputs = dependencies.get(join(projectRoot, 'ambiguous.api')).output;
  outputs.push(outputs[0]);
  add('node_modules/dependency.component');
  add(join(temp(t), 'outside.api'));
  add('unsupported.other');
  add('asset.image');
  add('asset.icon.component');
  add('asset.component', 'js/module/asset');
  add('config.json');
  add('script.api', 'js/script');
  add('wrong-wrapper.component', 'js/module', 'register');
  const emitted = code.join('\n');
  const run = (text: string) => JSON.parse(embed(text, { dependencies }, options, undefined, resolver).split('\n')[0]);
  const table = run(emitted);
  assert.deepEqual(table.files, ['client.ios.api', 'Login.component']);
  const locations = provider(table, () => {});
  assert.deepEqual(locations.lookup(table.revision, 'Error' + request + caller), {
    revision: table.revision, source: { file: 'client.ios.api', line: 7, column: 5 },
    frames: [{ file: 'Login.component', line: 7, column: 5 }],
  });
  assert.deepEqual(locations.lookup(table.revision, 'Error' + unverified + caller), { reason: 'noFrames' });
  assert.deepEqual(locations.lookup(table.revision, 'Error' + foreign + caller), { reason: 'noFrames' });
  assert.deepEqual(run(emitted.replace('send();', 'other();')).files, ['Login.component']);
});
