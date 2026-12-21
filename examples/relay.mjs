// Run after npm run build with two fresh Relay sessions and their API available.
import assert from 'node:assert/strict';
import { Client } from '../dist/src/client.js';

const client = new Client();
async function request(command) {
  const response = await client.request(command);
  assert.ok(response.ok, JSON.stringify(response.error ?? response.reason));
  return response;
}

const before = await request({ op: 'list' });
const [first = 'A', second = 'B'] = process.argv.slice(2);
assert.notEqual(first, second);
function address(name) {
  const session = before.sessions.find(s => s.name === name);
  assert.ok(session, 'No session named ' + name);
  const { hostRunId, sessionId, generation } = session;
  return { hostRunId, sessionId, generation };
}
const target = address(first);
const neighbor = address(second);
const wait = (target, testID, text) => request({ op: 'wait', target, testID, text });
const owners = status => status.sessions.filter(s => s.shown).map(s => s.sessionId);

await wait(neighbor, 'create');
const inbox = await wait(target, 'create');
const ref = { ...target, revision: inbox.tree.revision,
  elementId: inbox.tree.nodes.find(n => n.testID === 'create').elementId };
const press = await request({ op: 'press', target, ref });
console.log('press', press.action);
const editor = await wait(target, 'title', '');
assert.ok(!editor.tree.nodes.some(n => n.testID === 'discard'), 'Expected a form without a draft');
assert.ok(editor.tree.revision > ref.revision);
const stale = await client.request({ op: 'press', target, ref });
assert.equal(stale.error?.code, 'STALE_REF');

const text = 'RNBox check';
const fill = await request({ op: 'fill', target, testID: 'title', text });
console.log('fill', fill.action);
assert.equal(fill.action.nativeConfirmed, 'yes');
await wait(target, 'discard');
await wait(target, 'title', text);

const other = await request({ op: 'inspect', target: neighbor });
assert.ok(other.tree.nodes.some(n => n.testID === 'create'));
assert.ok(!other.tree.nodes.some(n => n.testID === 'title' || n.testID === 'discard'));
assert.deepEqual(owners(await request({ op: 'list' })), owners(before));
console.log(`${first} · Editor open with a draft. ${second} · Task list. Window ownership is unchanged.`);
