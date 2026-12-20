// Run against a connected injected host and two disposable prepare-js outputs.
import assert from 'node:assert/strict';
import {existsSync, lstatSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {Client} from '../../dist/src/client.js';
import {Sessions} from '../../compatibility/sessions.mjs';

const [platform, first, second] = process.argv.slice(2);
assert(['android', 'ios'].includes(platform) && first && second && process.env.RNBOX_HOME);
const roots = [first, second].map(path => realpathSync(path));
assert.notEqual(roots[0], roots[1]);
for (const root of roots) {
  assert(!existsSync(join(root, '.git')));
  assert.equal(JSON.parse(readFileSync(join(root, '.injected-test.json'))).root, root);
}
const file = join(roots[0], 'src/InjectedProbe.tsx');
const original = readFileSync(new URL('./InjectedProbe.tsx', import.meta.url), 'utf8');
const updated = original.replace('>v1<', '>v2<');
assert.notEqual(original, updated);
function change(before, after) {
  assert.equal(realpathSync(file), file);
  assert.equal(lstatSync(file).nlink, 1);
  assert.equal(readFileSync(file, 'utf8'), before);
  writeFileSync(file, after);
}

const api = new Sessions(new Client(realpathSync(process.env.RNBOX_HOME)), 360000);
const {mode} = await api.attach({platform}, roots);
assert.equal(mode, 'manual');
const initial = await api.list();
assert.equal(initial.sessions.length, 0, 'Use a dedicated empty host');
const command = (s, op, options = {}) => api.request({op, target:s.target, ...options});
const wait = (s, id, text) => command(s, 'wait', {testID:'injected-' + id, text});
async function verify(s, revision = 'v1') {
  const {tree} = await command(s, 'inspect');
  for (const [id, expected] of Object.entries({revision, input:s.value, probe:'relay:' + s.value,
    storage:s.value, count:String(s.calls)})) {
    const nodes = tree.nodes.filter(n => n.testID === 'injected-' + id);
    assert.deepEqual(nodes.map(n => n.text), [expected], s.name + ' ' + id);
  }
  console.log(s.name, s.target.generation, revision, s.value);
}
async function run(s, value, stored = 'empty') {
  await wait(s, 'storage', stored);
  s.calls ??= 0;
  await wait(s, 'count', String(s.calls));
  s.value = value;
  await command(s, 'fill', {testID:'injected-input', text:value});
  await wait(s, 'input', value);
  await command(s, 'press', {testID:'injected-run'});
  await wait(s, 'probe', 'relay:' + value);
  await wait(s, 'count', String(++s.calls));
  await verify(s);
}
async function reread(s) {
  s.reads ??= 0;
  await command(s, 'press', {testID:'injected-read'});
  await wait(s, 'reads', String(++s.reads));
  await verify(s);
  console.log('fresh read', s.name, s.reads, s.value);
}
try {
  const a = await api.create(roots[0], 'probe-a');
  const b = await api.create(roots[1], 'probe-b');
  await command(b, 'show', {switch:true});
  await run(b, 'Maple-B');
  await run(a, 'Cedar-A');
  await reread(b);
  change(original, updated);
  try {
    await wait(a, 'revision', 'v2');
    await verify(a, 'v2');
    await reread(b);
  } finally { change(updated, original); }
  await wait(a, 'revision', 'v1');
  await verify(a);
  await command(a, 'show', {switch:true});
  await verify(a);
  await command(b, 'show', {switch:true});
  await api.reset(a);
  a.calls = 0;
  await reread(b);
  await run(a, 'Elm-A', 'Cedar-A');
  await api.destroy(a);
  await reread(b);
  const c = await api.create(roots[0], 'probe-recreated');
  await run(c, 'Pine-C');
  await reread(b);
  await run(b, 'Birch-B', 'Maple-B');
  await reread(b);
  await verify(c);
  assert.equal((await api.list()).window.owner?.sessionId, b.target.sessionId);
  await command(b, 'hide');
  assert.equal((await api.list()).window.owner?.sessionId, undefined);
  await command(b, 'show', {switch:true});
  await command(b, 'press', {testID:'settings'});
  await command(b, 'wait', {testID:'theme-system'});
  await verify(c);
  if (platform === 'android') {
    const {action} = await command(b, 'back');
    console.log('back', action);
    await command(b, 'wait', {testID:'theme-system', absent:true});
    await reread(b);
  }
  console.log('hide, show, settings and neighbour OK');
} finally {
  assert.deepEqual(await api.cleanup(), []);
}
