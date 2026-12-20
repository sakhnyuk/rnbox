import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { bind } from '../src/index.js';
import { startListener } from '../src/embedded-cli/index.js';
import { saveScreenshot } from '../src/visual/artifacts.js';
import { encodePng } from '../src/visual/png.js';
import { child, bin, cli, environment, hosted, install } from './emb-cli-fixture.js';
import { fixture } from './emb-setup-fixture.js';

// Legacy Hosted refusals also print a diagnostic to stderr.
async function hostedRefusal(root: string, args: string[]) {
  const { exit, out } = await child(root, [bin, ...args, '--json']);
  assert.equal(exit, 1);
  const response = JSON.parse(out);
  assert.equal(response.ok, false);
  return response;
}

// Only approved JSON commands run, as argv in a disposable project. Never invoke a shell.
async function recipe(t: TestContext, root: string, topic: string, checkAll = true) {
  process.env.RNBOX_NO_UPDATE_CHECK = '1';
  const { exit, out, err } = await child(root, [bin, 'skills', topic]);
  assert.equal(exit, 0, err);
  const lines = [...out.matchAll(/^```sh\n([\s\S]*?)\n```$/gm)].flatMap(m => m[1]!.split('\n'));
  let index = 0;
  if (checkAll) t.after(() => assert.equal(index, lines.length, topic + ' has unchecked CLI examples'));
  return (expected: string, code = 0) => {
    const line = lines[index++];
    assert.equal(line, 'rnbox ' + expected + ' --json');
    // The only quoted argument in these examples is compact JSON for --mask.
    const args = line.split(' ').slice(1, -1).map(part => part.replace(/^'(.+)'$/, '$1'));
    return topic === 'visual' && args[0] === 'screenshot' && code === 1
      ? hostedRefusal(root, args) : cli(root, args, code);
  };
}

test('install guide applies only the planned permissions, handles both owners and blocks unknown layouts', async t => {
  environment(t);
  const { root, file } = fixture(t);
  const run = await recipe(t, root, 'install');
  assert.deepEqual((await run('embedded doctor')).active, []);
  const plan = 'embedded plan --platform android --operations press,fill,wait,owners --port 18473';
  const candidate = await run(plan);
  assert.deepEqual(candidate.adapter.policy, { capabilities: ['inspect', 'press', 'fill', 'owners'], testData: false });
  assert.match(candidate.digest, /^[0-9a-f]{64}$/);
  const apply = ['embedded', 'apply', ...plan.split(' ').slice(2), '--plan', candidate.digest];
  assert.equal((await cli(root, [...apply, '--test-data'], 1)).code, 'PLAN_CHANGED');
  const installed = await cli(root, apply);
  assert.equal(installed.policy.testData, false);
  assert.equal((await cli(root, apply)).changed, false);
  assert.equal((await cli(root, ['embedded', 'doctor'])).active[0].targetId, installed.targetId);
  const target = ['--target', installed.targetId];
  assert.equal((await cli(root, ['embedded', 'verify', ...target], 1)).code, 'NO_LISTENER');
  assert.equal((await cli(root, ['skills', 'meta', 'remove'], 1)).error.code, 'META_OWNED');
  assert.equal((await cli(root, ['embedded', 'remove', ...target])).removed, true);

  const meta = (await run('skills meta plan')).result;
  assert.equal(meta.action, 'create');
  await cli(root, ['skills', 'meta', 'apply', '--plan', meta.digest]);
  assert.equal((await cli(root, ['skills', 'meta', 'plan'])).result.action, 'unchanged');
  file('metro.config.js', 'throw Error()');
  assert.equal((await cli(root, plan.split(' '), 1)).state, 'blocked');
  assert.equal((await cli(root, ['skills', 'meta', 'remove'])).result.owner, 'standalone');
});

for (const mode of ['embedded', 'hosted']) {
  test('debug guide resolves JSX and reads independent event streams in ' + mode, async t => {
    const { home, root } = environment(t);
    const run = await recipe(t, root, 'debug', mode === 'hosted');
    assert.equal((await cli(root, ['status'], 1)).code, 'NO_TARGET');
    if (mode === 'embedded') {
      const local = await install(t, root);
      await startListener(local.item);
      await local.attach();
      process.env.RNBOX_CONTEXT = await bind({ project: root, targetId: local.item.installationId, testData: false });
    } else {
      await hosted(t, home, root);
      process.env.RNBOX_CONTEXT = await bind({ project: root, session: 'A', testData: false });
    }
    const status = (await run('status')).result;
    assert.equal(status.mode, mode);
    assert.equal(status.testData, false);
    const [node] = (await run('inspect')).result.nodes;
    assert.equal(node.testID, 'title');
    assert(!('value' in node));
    const source = (await run('owners --test-id title')).result.components[0].source;
    assert.deepEqual(source, { file: 'src/Editor.tsx', line: 4, column: 3 });
    assert.deepEqual((await run('react --test-id title')).result.components[0].source, source);
    assert.equal((await run('network')).result.source, 'xhr');
    for (const op of ['logs', 'errors']) {
      const { historyId, nextCursor } = (await run(op)).result;
      const next = await cli(root, [op, '--since', String(nextCursor), '--history-id', historyId]);
      assert.equal(next.result.historyId, historyId);
    }
    if (mode === 'hosted') {
      assert.equal((await run('health A')).op, 'health');
      assert.equal((await run('diagnose A')).op, 'diagnose');
    }
  });
}

for (const topic of ['e2e', 'performance']) {
  test(topic + ' guide checks a synthetic edit on the bound connection', async t => {
    const { root } = environment(t);
    const run = await recipe(t, root, topic);
    const local = await install(t, root);
    await startListener(local.item);
    await local.attach();
    const { installationId: targetId } = local.item;
    process.env.RNBOX_CONTEXT = await bind({ project: root, targetId, testData: true });
    const nodes = local.results.inspect.nodes;
    const title = nodes[0]!;
    const button = (testID: string) => ({ ...title, element: randomUUID(), testID, tag: 9 });
    if (topic === 'e2e') nodes[0] = button('create');
    assert.equal((await run('status')).result.targetId, targetId);
    assert.equal((await run('inspect')).result.nodes[0].testID, nodes[0]!.testID);
    if (topic === 'e2e') {
      await run('wait --test-id create');
      await run('press --test-id create');
      nodes[0] = title;
      await run('wait --test-id title');
    } else {
      assert.equal((await run('profile start')).result.active, true);
    }
    await run('fill --test-id title --text Draft42');
    await run('wait --test-id title --value Draft42');
    assert.equal(local.calls.filter(q => q.op === 'fill').length, 1);
    if (topic === 'e2e') {
      assert.equal((await cli(root, ['wait', '--test-id', 'discard', '--timeout-ms', '200'], 1)).code, 'TIMEOUT');
      nodes.push(button('discard'));
      const snapshot = (await run('wait --test-id discard')).result;
      assert.equal(snapshot.nodes[0].value, 'Draft42');
      assert.equal(snapshot.nodes[1].testID, 'discard');
    } else {
      assert.equal((await run('profile read')).result.active, true);
      const stopped = (await run('profile stop')).result;
      assert.equal(stopped.active, false);
      assert.equal(stopped.commits, local.results.profile.commits);
      assert.equal((await cli(root, ['profile', 'read'], 1)).code, 'NOT_FOUND');
    }
  });
}

test('sessions guide distinguishes two addresses and rejects stale writes', async t => {
  const { root, home } = environment(t);
  const run = await recipe(t, root, 'sessions');
  const host = await hosted(t, home, root);
  const [a] = (await run('session list')).sessions;
  await run('session create B');
  assert.equal((await run('session list')).sessions.length, 2);
  const first = (await run('status --session A')).result;
  const second = (await run('status --session B')).result;
  assert.notEqual(first.targetId, second.targetId);
  assert.equal((await run('inspect A')).sessionId, a.sessionId);
  assert.notEqual((await run('inspect B')).sessionId, a.sessionId);
  process.env.RNBOX_CONTEXT = randomUUID();
  assert.equal((await cli(root, ['stop'], 2)).code, 'CONTEXT_LOST');
  assert.equal((await cli(root, ['session', 'list'])).sessions.length, 2);
  const address = ['--host-run-id', a.hostRunId, '--session-id', a.sessionId, '--generation', String(a.generation)];
  await cli(root, ['session', 'reset', ...address]);
  const stale = await hostedRefusal(root, ['press', ...address, '--test-id', 'title']);
  assert.equal(stale.error.code, 'STALE_SESSION');
  assert(!host.calls.includes('press'));
});

test('visual guide refuses an unsupported host and compares local PNG pairs with an explicit tolerance', async t => {
  const { root, home } = environment(t);
  const run = await recipe(t, root, 'visual');
  await hosted(t, home, root);
  for (const command of ['screenshot A --wait stable --out before.png', 'screenshot A --test-id create --out button.png'])
    assert.equal((await run(command, 1)).error.code, 'UNSUPPORTED');

  async function shot(name: string, rgba: Buffer) {
    await saveScreenshot({
      out: join(root, name), png: encodePng({ width: 2, height: 2, rgba }),
      metadata: { requestId: 'r', hostRunId: 'h', sessionId: 'a', generation: 1, reactNative: '0.88.2',
        image: { platform: 'android', source: 'pixelCopy', scale: 2, revision: 1, appearance: 'light', osVersion: '16',
          rootWidth: 2, rootHeight: 2, rect: { x: 0, y: 0, width: 2, height: 2 } } },
    });
  }
  await shot('before.png', Buffer.alloc(16));
  await shot('after.png', Buffer.from([9, 0, 0, 0, 0, 0, 3, 0, 0, 0, 2, 0, 0, 0, 0, 0]));
  const strict = await run('diff before.png after.png --out changes.png', 1);
  assert.equal(strict.differentPixels, 3);
  const reviewed = await run('diff before.png after.png --out reviewed.png --threshold 2 --max-diff-pixels 1' +
    ` --mask '[{"x":0,"y":0,"width":1,"height":1}]'`);
  assert.equal(reviewed.match, true);
  assert.equal(reviewed.differentPixels, 1);
  assert.equal(reviewed.comparedPixels, 3);
});
