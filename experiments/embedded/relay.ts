import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { listenEmbedded, select, type Reference, type Snapshot } from '@rnbox/client';

const work = process.argv[2]!;
const config = JSON.parse(await readFile(join(work, 'connection.json'), 'utf8'));
const file = join(work, 'relay/src/Editor.tsx');
const original = await readFile(file, 'utf8');
const edited = original.replace('>Название</', '>Название HMR</');
assert.notEqual(original, edited);

const app = await listenEmbedded(config);
const has = (tree: Snapshot, id: string) => tree.nodes.some(node => node.testID === id);

async function exercise(before: string, after: string, old?: Reference) {
  const {runtime} = await app.ready(old ? {after: old.runtime} : {});
  const list = await app.waitFor(t => has(t, 'create'));
  assert.equal(list.runtime, runtime);
  assert(!has(list, 'title'));
  console.log('list', runtime, list.appState, list.nodes.length);
  await app.press(select(list, 'create'));
  const editor = await app.waitFor(t => has(t, 'title') && !has(t, 'discard'));
  const title = select(editor, 'title');
  const {components} = (await app.owners(title)).owners[0]!;
  assert(components.some(c => c.name === 'Editor'));
  const source = components.find(c => c.name === 'TextInput')?.source;
  assert.equal(source?.file, 'src/Editor.tsx');
  console.log('title', title.tag, source);
  if (old) {
    await assert.rejects(app.fill(old, 'old'), {code: 'STALE_REF'});
    // Also exercise the native identity check independently of the client runtime guard.
    await assert.rejects(app.fill({...old, runtime}, 'old'), {code: 'STALE_REF'});
    assert.equal((await app.inspect()).nodes.find(n => n.testID === 'title')?.text, '');
    console.log('STALE_REF client + native', old.tag, title.tag);
  }
  const draft = 'External-' + Date.now();
  await app.fill(title, draft);
  const changed = (t: Snapshot) => has(t, 'discard') &&
    t.nodes.some(n => n.testID === 'title' && n.text === draft);
  await app.waitFor(changed);
  assert.equal(await readFile(file, 'utf8'), before);
  await writeFile(file, after);
  const label = after === original ? 'Название' : 'Название HMR';
  const refreshed = await app.waitFor(t => changed(t) && t.nodes.some(n => n.text === label));
  assert.equal(refreshed.runtime, runtime);
  console.log('PASS', draft, label, refreshed.appState);
  return title;
}

try {
  const old = await exercise(original, edited);
  const reload = await fetch('http://127.0.0.1:8081/reload', {signal: AbortSignal.timeout(5000)});
  assert(reload.ok);
  await exercise(edited, original, old);
} finally {
  await app.close();
  if (await readFile(file, 'utf8') === edited) await writeFile(file, original);
}
