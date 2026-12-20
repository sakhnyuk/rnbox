import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { select } from '@rnbox/client';
import { embeddedFixture } from './embedded-fixture.js';

const node = {testID: 'input', tag: 18, type: 'EditText', element: randomUUID()};
const tree = {appState: 'active', nodes: [node]};

test('embedded: authenticate, resolve a unique element, reject a second peer', async t => {
  const {app, connect, attach} = await embeddedFixture(t);
  await assert.rejects(once(connect('wrong'), 'open'), /401/);
  const first = await attach();
  assert.equal((await app.ready()).runtime, first.runtime);
  const other = await attach();
  await once(other.socket, 'close');
  const snapshot = app.inspect();
  const query = await first.next();
  assert.equal(query.op, 'inspect');
  first.reply(randomUUID(), {wrong: true});
  first.reply(query.id, tree);
  const result = await snapshot;
  assert.equal(result.runtime, first.runtime);
  assert.throws(() => select(result, 'absent'), {code: 'NOT_FOUND'});
  assert.throws(() => select({...result, nodes: [node, node]}, 'input'), {code: 'AMBIGUOUS'});
  const fill = app.fill(select(result, 'input'), 'draft');
  const q = await first.next();
  assert(q.op === 'fill' && q.value === 'draft' && q.ref.element === node.element);
  first.reply(q.id, true);
  await fill;
});

test('embedded: disconnect never replays a write, even with a reused tag', async t => {
  const {app, attach} = await embeddedFixture(t);
  const first = await attach();
  const {runtime} = await app.ready();
  const ref = select({...tree, runtime}, 'input');
  const action = assert.rejects(app.press(ref), {code: 'DISCONNECTED'});
  assert.equal((await first.next()).op, 'press');
  await assert.rejects(app.inspect(), {code: 'BUSY'});
  first.socket.terminate();
  await action;
  const second = await attach();
  assert.equal((await app.ready({after: runtime})).runtime, second.runtime);
  await assert.rejects(app.fill(ref, 'old'), {code: 'STALE_REF'});
  const fresh = app.inspect();
  const q = await second.next();
  assert.equal(q.op, 'inspect');
  second.reply(q.id, tree);
  assert.equal((await fresh).runtime, second.runtime);
});

test('embedded: capability checks, malformed responses, timeout and late replies', async t => {
  const {app, attach} = await embeddedFixture(t);
  const peer = await attach(['inspect']);
  const {runtime} = await app.ready();
  await assert.rejects(app.press(select({...tree, runtime}, 'input')), {code: 'UNSUPPORTED'});
  const pending = assert.rejects(app.waitFor(() => true, 100), {code: 'TIMEOUT'});
  const late = await peer.next();
  await pending;
  const bad = assert.rejects(app.inspect(), {code: 'BAD_RESPONSE'});
  const q = await peer.next();
  peer.reply(late.id, tree);
  peer.reply(q.id, {nodes: 'invalid'});
  await bad;
  const waiting = assert.rejects(app.inspect(), {code: 'CLOSED'});
  await app.close();
  await waiting;
});

test('embedded: owners cannot expose an absolute or escaping source', async t => {
  const {app, attach} = await embeddedFixture(t);
  const peer = await attach();
  const {runtime} = await app.ready();
  for (const file of ['../unsafe.tsx', '/home/private.tsx', 'C:\\secret', 'dir/../outside.js']) {
    const result = assert.rejects(app.owners(select({...tree, runtime}, 'input')), {code:'BAD_RESPONSE'});
    const q = await peer.next();
    peer.reply(q.id, {commitSeq:1, omitted:0, owners:[{tag:node.tag, components:[
      {name:'Editor', source:{file, line:1, column:1}},
    ]}]});
    await result;
  }
});
