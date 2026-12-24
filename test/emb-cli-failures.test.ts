import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { once } from 'node:events';
import test from 'node:test';
import { connect } from '../src/index.js';
import { cli, environment, install } from './emb-cli-fixture.js';
import { exampleAction, profileWindow } from './embedded-fixture.js';

test('duplicate selectors and secure controls cannot dispatch actions', async t => {
  const { root } = environment(t);
  const app = await install(t, root);
  const row = app.results.inspect.nodes[0]!;
  app.results.inspect.nodes.push({ ...row, element: randomUUID() });
  const press = ['press', '--test-id=title'];
  assert.equal((await cli(root, press, 1)).code, 'AMBIGUOUS');
  app.results.inspect.nodes.pop();
  row.secure = true;
  delete row.value;
  assert.equal((await cli(root, press, 1)).code, 'SECURE');
  row.secure = false;
  row.testID = 'accountPassword';
  row.value = 'dummy';
  assert(!JSON.stringify(await cli(root, ['inspect'])).includes('dummy'));
  assert.equal((await cli(root, ['fill', '--test-id=accountPassword', '--text=change'], 1)).code, 'SECURE');
  assert(app.calls.every(c => c.op === 'inspect'));
});

test('a pending write excludes competing CLI work and is never replayed on disconnect', async t => {
  const { root } = environment(t);
  const peer = await install(t, root);
  const app = await connect({ project: root });
  t.after(() => app.close());
  const sent = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  peer.handle = async ({ command }) => {
    if (command.op === 'inspect') return peer.results.inspect;
    sent.resolve();
    await done.promise;
    return exampleAction;
  };
  const write = assert.rejects(app.press({ testID: 'title' }), { code: 'DISCONNECTED', outcome: 'unknown' });
  await sent.promise;
  assert.equal((await cli(root, ['inspect'], 1)).code, 'SESSION_BUSY');
  await peer.disconnect();
  done.resolve();
  await write;
  assert.equal(peer.calls.filter(c => c.op === 'press').length, 1);
});

test('IPC rejects extra frames, oversized input and stale bindings before dispatch', async t => {
  const { root } = environment(t);
  const peer = await install(t, root);
  const { binding } = peer;
  async function raw(value: string) {
    const socket = createConnection(peer.destination.path);
    let result = '';
    socket.on('data', chunk => result += chunk);
    const closed = new Promise<void>(done => socket.on('close', () => done()));
    socket.on('error', () => {});
    await once(socket, 'connect');
    socket.write(value + '\n');
    await closed;
    return result;
  }
  const q = { projectId: binding.projectId, version: 7, binding, id: randomUUID(), deadline: Date.now() + 1000,
    op: 'call', command: { op: 'inspect' } };
  assert.equal(await raw(JSON.stringify(q) + '\n{}'), '');
  assert.equal(await raw('x'.repeat(1024 * 1024 + 1)), '');
  assert.equal(JSON.parse(await raw(JSON.stringify({ ...q, deadline: 1 }))).code, 'TIMEOUT');
  assert.equal(JSON.parse(await raw(JSON.stringify({ ...q, binding: { ...binding, runtime: randomUUID() } }))).code, 'STALE_TARGET');
  assert.deepEqual(peer.calls, []);
});

test('the full retained profile crosses HTTP and IPC without losing dispatch or commit evidence', async t => {
  const { root } = environment(t);
  const peer = await install(t, root);
  peer.results.profile = profileWindow();
  await cli(root, ['profile', 'start']);
  const { result } = await cli(root, ['profile', 'stop']);
  assert.deepEqual(result, peer.results.profile);
  assert.equal(result.samples?.length, 100);
  assert.equal(result.dispatches?.length, 200);
});

for (const platform of ['android', 'ios'] as const) {
  test(platform + ' credential-related labels remain actionable and ordinary email fields remain readable', async t => {
    const { root } = environment(t);
    const peer = await install(t, root, platform);
    const row = peer.results.inspect.nodes[0]!;
    const button = platform === 'ios' ? 'RCTViewComponentView' : 'ReactViewGroup';
    const input = platform === 'ios' ? 'RCTTextInputComponentView' : 'ReactEditText';
    row.type = button;
    delete row.value;
    row.text = 'Continue';
    for (const testID of ['auth-submit', 'session-refresh', 'resetPasswordButton']) {
      row.testID = testID;
      peer.results.react.components[0]!.props = [{ name: 'testID', value: testID }];
      const select = ['--test-id', testID];
      assert.equal((await cli(root, ['press', ...select])).result.nativeConfirmed, 'yes');
      assert.equal((await cli(root, ['owners', ...select])).result.components[0].name, 'Editor');
      assert.equal((await cli(root, ['react', ...select])).result.components[0].props[0].value, testID);
    }
    delete row.text;
    row.type = input;
    row.testID = 'auth-email';
    row.value = 'test@example.com';
    assert.equal((await cli(root, ['inspect'])).result.nodes[0].value, row.value);
    await cli(root, ['fill', '--test-id', row.testID, '--text', 'new@example.com']);
    assert.equal(row.value, 'new@example.com');
    row.testID = 'auth-password';
    assert.equal((await cli(root, ['inspect'])).result.nodes[0].value, undefined);
    row.testID = 'unrelated';
    row.secure = true;
    delete row.value;
    assert.equal((await cli(root, ['fill', '--test-id', row.testID, '--text=x'], 1)).code, 'SECURE');
    assert.equal(peer.calls.filter(c => c.op === 'press').length, 3);
    assert.equal(peer.calls.filter(c => c.op === 'fill').length, 1);
  });
}
