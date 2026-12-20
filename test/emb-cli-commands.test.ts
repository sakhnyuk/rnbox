import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { bind, connect } from '../src/index.js';
import { socketPath } from '../src/socket.js';
import { startListener } from '../src/embedded-cli/index.js';
import { bin, child, cli, environment, hosted, install } from './emb-cli-fixture.js';
import { project, temp } from './fixture.js';

for (const mode of ['embedded', 'hosted']) {
  test(mode + ' CLI and TS share selectors, results, limits and the recording owner', async t => {
    const { home, root } = environment(t);
    const selection = await (async () => {
      if (mode === 'hosted') {
        await hosted(t, home, root);
        return { session: 'A' };
      }
      const local = await install(t, root);
      await startListener(local.item);
      await local.attach();
      return { targetId: local.item.installationId };
    })();
    const options = { project: root, ...selection, testData: true };
    const owner = await bind(options);
    const other = await bind(options);
    process.env.RNBOX_CONTEXT = owner;
    const app = await connect({ project: root });
    t.after(() => app.close());
    async function compare(args: string[], ts: Promise<unknown>, input = '') {
      const expected = JSON.parse(JSON.stringify(await ts));
      const { result } = await cli(root, args, 0, input);
      assert.deepEqual(result, expected);
    }
    const id = { testID: 'title' };
    const selector = ['--test-id', id.testID];
    await compare(['status'], app.status());
    await compare(['inspect'], app.inspect());
    await compare([...selector, 'press'], app.press(id));
    const text = '  Кириллица 🌲\n\r\n';
    await compare(['fill', ...selector, '--stdin'], app.fill(id, text), text);
    await compare(['wait', ...selector, '--value', text], app.wait({ ...id, value: text }));
    await compare(['owners', ...selector], app.owners(id));
    await compare(['react', ...selector], app.react(id));
    await compare(['react'], app.react());
    await compare(['network'], app.network());
    await compare(['network', 'clear'], app.network('clear'));
    await compare(['logs', '--since', '0'], app.logs({ since: 0 }));
    await compare(['errors'], app.errors());
    await assert.rejects(app.press({ testID: 'missing' }), { code: 'NOT_FOUND', outcome: 'rejected' });
    const refusal = await cli(root, ['press', '--test-id=missing'], 1);
    assert.equal(refusal.code, 'NOT_FOUND');
    assert.equal(refusal.outcome, 'rejected');

    assert((await cli(root, ['profile', 'start'])).result.active);
    await compare(['profile'], app.profile('read'));
    const address = ['--target', (await app.status()).targetId];
    process.env.RNBOX_CONTEXT = other;
    for (const action of ['start', 'read', 'stop'])
      assert.equal((await cli(root, ['profile', action, ...address], 1)).code, 'SESSION_BUSY');
    process.env.RNBOX_CONTEXT = randomUUID();
    assert.equal((await cli(root, ['profile', 'stop'], 1)).code, 'CONTEXT_LOST');
    assert.equal((await cli(root, ['profile', 'stop', ...address], 1)).code, 'SESSION_BUSY');
    assert(!(await app.profile('stop')).active);
    process.env.RNBOX_CONTEXT = owner;
    assert((await app.profile('start')).active);
    await compare(['profile', 'read', ...address], app.profile('read'));
    assert(!(await cli(root, ['profile', 'stop'])).result.active);
    await assert.rejects(app.profile('read'), { code: 'NOT_FOUND' });
  });
}

test('no app, malformed commands, lost or missing context and hidden values cause no writes', async t => {
  const { root } = environment(t);
  assert.equal((await cli(root, ['status'], 1)).code, 'NO_TARGET');
  const local = await install(t, root);
  await startListener(local.item);
  await local.attach();
  const { installationId } = local.item;
  const address = ['--target', installationId];
  for (const args of [
    ['inspect', 'A', ...address], ['inspect', '--session', 'A', ...address],
    ['press', '--test-id', 'title', '--test-id=other'], ['press', '--test-id='], ['inspect', '--host', 'embedded'],
    ['fill', '--test-id', 'title', '--stdin', '--text='], ['fill', '--test-id', 'title'], ['inspect', '--ref={}'],
    ['react', '--timeout-ms', '0'], ['logs', '--since=-1'], ['errors', '--history-id', 'x'],
    ['wait', '--test-id', 'title', '--absent', '--value='], ['profile', 'A', 'stop', ...address],
    ['network', 'A', 'clear', '--session=A'], ['network', '--host-run-id=h', ...address], ['status', 'A'],
    ['embedded', 'stop', '--platform', 'bad'], ['owners', 'title'], ['press', '--platform=ios'],
  ]) assert.equal((await cli(root, args, 2)).code, 'INVALID_OPTIONS');
  const marker = randomUUID();
  const bad = await cli(root, ['fill', '--test-id=title', '--stdin'], 2, marker.repeat(64));
  assert(!JSON.stringify(bad).includes(marker));
  const context = await bind({ project: root, targetId: installationId, testData: false });
  const fill = ['fill', '--test-id=title', '--stdin'];
  assert.equal((await cli(root, fill, 1, marker)).code, 'CONTEXT_REQUIRED');
  process.env.RNBOX_CONTEXT = randomUUID();
  assert.equal((await cli(root, fill, 1, marker)).code, 'CONTEXT_LOST');
  process.env.RNBOX_CONTEXT = context;
  assert.equal((await cli(project(t), fill, 1, marker)).code, 'CONTEXT_LOST');
  assert.equal((await cli(root, ['inspect', '--test-data', ...address])).result.nodes[0].value, undefined);
  assert.equal((await cli(root, ['wait', '--test-id=title', '--value='], 1)).code, 'UNSUPPORTED');
  assert.deepEqual(local.calls, [{ op: 'inspect' }]);
  for (const value of ['', ' \n', '🌲'.repeat(1024)]) {
    assert((await cli(root, fill, 0, value)).ok);
    assert(local.results.inspect.nodes[0]!.value === value);
  }
});

test('ambiguous Hosted names are checked globally, old and new disambiguations both work', async t => {
  const { home, root } = environment(t);
  const outside = temp(t);
  const local = await install(t, root);
  await startListener(local.item);
  await local.attach();
  const remote = await hosted(t, home, project(t), 'start');
  const name = local.item.installationId;
  process.env.RNBOX_CONTEXT = await bind({ project: root, targetId: name });
  for (const action of ['start', 'clear', 'read', 'stop']) {
    if (action !== 'start') assert((await remote.client.request({ op: 'create', name: action, project: project(t) })).ok);
    const verbs = action === 'clear' ? ['network'] : action === 'read' ? ['network', 'profile'] : ['profile'];
    for (const op of verbs) {
      const before = remote.calls.length;
      for (const cwd of [root, outside]) {
        const result = await cli(cwd, [op, action], 2);
        assert.equal(result.code, 'AMBIGUOUS_COMMAND');
        assert(result.hint.includes(`rnbox ${op} ${action} read`));
      }
      assert.equal(remote.calls.length, before);
      assert.equal(local.calls.length, 0);
      assert((await cli(outside, [op, action, 'read'])).ok);
    }
  }
  assert((await cli(root, ['profile', 'start', '--target', name])).result.active);
  assert((await cli(root, ['network', 'clear', '--target', name])).ok);
  assert(!(await cli(root, ['profile', 'stop', '--target', name])).result.active);
});

test('old addresses and option values reach only legacy dispatch, bare stop makes no discovery request', async t => {
  const { home, root } = environment(t);
  const requests: any[] = [];
  let opened = 0;
  const server = createServer(socket => {
    opened++;
    socket.once('data', data => {
      requests.push(JSON.parse(data.toString()));
      socket.end('{"ok":true}\n');
    });
  }).listen(socketPath(home));
  await once(server, 'listening');
  try {
    const target = ['--host-run-id', 'h', '--session-id', 's', '--generation', '1'];
    for (const args of [['--text=stop', 'fill', 'start', '--test-id', 'inspect'], ['--react', 'inspect', 'A'],
      ['profile', 'A', 'start'], ['network', 'A', 'clear'], ['profile', ...target, 'stop'],
      ['--test-id', 'profile', 'press', ...target]]) assert((await cli(root, args)).ok);
    assert.deepEqual(requests.map(r => r.op), ['fill', 'inspect', 'profile', 'network', 'profile', 'press']);
    assert.equal(requests[0].target, 'start');
    assert.deepEqual(requests[4].target, { hostRunId: 'h', sessionId: 's', generation: 1 });
    process.env.RNBOX_CONTEXT = randomUUID();
    for (const args of [['--json', 'stop'], ['stop', '--json']]) {
      const run = await child(temp(t), [bin, ...args]);
      assert.equal(run.exit, 2);
      assert.equal(JSON.parse(run.out).code, 'CONTEXT_LOST');
    }
    assert.equal(opened, 6);
  } finally { server.close(); }
});

test('same Hosted name after reset cannot inherit the bound address or an old profile', async t => {
  const { home, root } = environment(t);
  const { client, calls } = await hosted(t, home, root);
  process.env.RNBOX_CONTEXT = await bind({ project: root, session: 'A' });
  assert((await cli(root, ['profile', 'start'])).result.active);
  assert((await client.request({ op: 'reset', target: 'A' })).ok);
  const count = calls.length;
  assert.equal((await cli(root, ['fill', '--test-id=title', '--text='], 1)).code, 'STALE_TARGET');
  assert.equal((await cli(root, ['profile', 'stop'], 1)).code, 'STALE_TARGET');
  assert.equal((await cli(root, ['profile', 'stop', '--session', 'A'], 1)).code, 'NOT_FOUND');
  assert.equal(calls.length, count);
});

test('the same refusal reaches TS and CLI for all operations without a current binding', async t => {
  const { root } = environment(t);
  const local = await install(t, root);
  await startListener(local.item);
  await local.attach();
  process.env.RNBOX_CONTEXT = randomUUID();
  await assert.rejects(connect({ project: root }), { code: 'CONTEXT_LOST', outcome: 'rejected' });
  for (const args of [['status'], ['inspect'], ['owners', '--test-id=title'], ['press', '--test-id=title'],
    ['fill', '--text=', '--test-id=title'], ['wait', '--test-id=title'], ['react'], ['network', 'clear'],
    ['logs'], ['errors'], ['profile', 'start']]) {
    const result = await cli(root, args, 1);
    assert.equal(result.code, 'CONTEXT_LOST');
    assert.equal(result.outcome, 'rejected');
  }
  assert.equal(local.calls.length, 0);
});
