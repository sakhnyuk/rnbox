import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { inspectorRequest, inspectorRequestV4, type InspectorCommandV4 } from '@rnbox/client/embedded';
import { bind } from '../src/app/index.js';
import { installationDirectory, key, readConnection } from '../src/app/registry.js';
import { startListener } from '../src/embedded-cli/index.js';
import { bin, child, cli, environment, hosted, install } from './emb-cli-fixture.js';
import { traceFixture } from './emb-contract-trace-fixture.js';
import { networkFixture } from './emb-contract-network-fixture.js';
import { exampleResults } from './embedded-fixture.js';
import { project } from './fixture.js';

const start = ['start', '--capture', 'details', '--policy', 'relay'];
const clear = ['clear', '--details'];

// Real processes and transports, synthetic responses at the authenticated probe boundary.
async function setup(t: TestContext, tracePlatform?: 'android' | 'ios') {
  const { root, home } = environment(t);
  const { item, dir } = await install(t, root, tracePlatform);
  const targetId = item.installationId;
  const legacy = networkFixture(item.platform, root);
  const { exchanges, ready, counters } = legacy;
  const trace = tracePlatform && traceFixture(tracePlatform, undefined, root);
  const { config, hello } = trace || legacy;
  const policy = config.installation.policy;
  if (!trace) policy.capabilities.push('inspect', 'press');
  const installation = { ...config.installation, installationId: targetId };
  writeFileSync(join(dir, 'installation.json'), JSON.stringify(installation));
  if (trace) {
    const parent = installationDirectory(home, installation);
    mkdirSync(parent, { mode: 0o700 });
    renameSync(dir, join(parent, targetId));
  }
  await startListener(installation);
  const { port, token, serverToken } = readConnection(targetId);
  const socket = new WebSocket('ws://127.0.0.1:' + port + '/embedded', {
    headers: { authorization: 'Bearer ' + token, origin: 'rnbox://embedded' },
  });
  t.after(() => socket.terminate());
  const [first] = await once(socket, 'message');
  assert.deepEqual(JSON.parse(first.toString()), { serverToken, version: config.version });
  socket.send(JSON.stringify({ ...hello, installationId: targetId, capabilities: policy.capabilities }));
  const calls: InspectorCommandV4[] = [];
  const state = { pending: false, hidden: false, inject: false, active: true, lost: 0, ignoreClear: false, visible: false, presses: 0, rejectNextPoll: false,
    hold: undefined as PromiseWithResolvers<void> | undefined };
  const results = exampleResults();
  results.inspect.nodes[0]!.testID = 'save';
  delete results.inspect.nodes[0]!.value;
  socket.on('message', data => {
    const frame = JSON.parse(data.toString());
    const reply = (result: object) => socket.send(JSON.stringify({ id: frame.id, ok: true, result }));
    if (frame.command.op === 'press') {
      state.visible = true;
      state.presses++;
      if (trace && frame.command.ticket) {
        const node = trace.correlation.nodes[0]!;
        assert(node.kind === 'action');
        node.actionId = frame.command.ticket.actionId;
        return reply({ ...results.press, actionId: node.actionId });
      }
      return reply(results.press);
    }
    if (frame.command.op === 'inspect') return reply(results.inspect);
    if (frame.command.op === 'network') return reply(results.network);
    const { command } = (trace ? inspectorRequestV4 : inspectorRequest).parse(frame);
    calls.push(command);
    const { captureId, generation, action } = command;
    const scope = { action, captureId, generation };
    const row = state.hidden ? { ...ready, url: undefined, request: { state: 'denied' }, response: { state: 'denied' } } : ready;
    if (command.action === 'list') {
      const { mode, after } = command;
      if (mode === 'changes' && state.rejectNextPoll) {
        state.rejectNextPoll = false;
        return socket.send(JSON.stringify({ id: frame.id, ok: false, code: 'BUSY', outcome: 'rejected' }));
      }
      const through = state.visible ? ready.seq : 0;
      const position = mode === 'snapshot' ? ready.startSeq : ready.seq;
      const rows = state.visible && mode !== 'head' && after < position ? [row] : [];
      const page = { ...scope, mode, through, next: through, hasMore: false, active: state.active,
        rows, ...counters, lost: state.lost };
      if (state.hold) {
        state.hold.resolve();
        state.hold = undefined;
        return setTimeout(() => reply(page), 550);
      }
      return reply(page);
    }
    if (command.action === 'get') {
      const selection = command.selection;
      const full = exchanges.get.response.result;
      assert(full.action === 'get');
      if ('select' in selection) {
        const { section, select } = selection;
        const body = full.sections[section]!.body!.filter(field => field.pointer === select);
        return reply({ ...scope, row: ready, sections: { [section]: { body } } });
      }
      if (selection.include) {
        const sections = { ...full.sections, correlation: trace?.correlation,
          transport: state.pending ? { state: 'pending', dropped: 0 } : trace?.transport };
        return reply({ ...scope, row, sections: state.hidden && !state.inject ? {} :
          Object.fromEntries(selection.include.map(k => [k, sections[k]])) });
      }
      return reply({ ...exchanges.preview.response.result, ...scope });
    }
    if (action === 'clear' && state.ignoreClear) return;
    if (action === 'stop') state.active = false;
    return reply({ ...exchanges[command.action].response.result, ...scope });
  });
  const target = { project: root, targetId };
  const context = await bind(target);
  process.env.RNBOX_CONTEXT = context;
  async function command(args: string[], exit = 0) {
    const result = await cli(root, ['network', ...args], exit);
    for (const secret of [context, token, serverToken]) assert(!JSON.stringify(result).includes(secret));
    return result;
  }
  return { root, home, target, context, state, calls, command };
}

test('CLI and external SDK share one binding across processes, from cursor before press through cleanup', async t => {
  const { root, state, calls, command } = await setup(t);
  const capture = await command(start);
  assert.equal(capture.op, 'network start');
  assert(capture.result.id && capture.result.cursor);
  const before = (await command(['list', '--method', 'PATCH', '--url', '/tasks/101'])).result;
  assert.deepEqual(before.rows, []);
  assert((await cli(root, ['press', '--test-id', 'save'])).ok);
  const match = (await command(['wait', '--since', before.cursor, '--method', 'PATCH', '--status', '4xx',
    '--slower-than', '11.5', '--failed', '--timeout-ms', '5000'])).result;
  assert.equal(match.status, 422);
  assert.equal(match.state, 'done');
  const { ref } = match;
  const sdk = await child(root, ['--input-type=module', '-e', `
    import { connect } from '${new URL('../src/index.js', import.meta.url).href}';
    const app = await connect();
    try { console.log(JSON.stringify(await app.networkInspector.list())); } finally { await app.close(); }
  `]);
  assert.equal(sdk.exit, 0);
  assert.equal(sdk.err, '');
  const page = JSON.parse(sdk.out);
  assert.deepEqual((await command(['list', '--status', '422', '--limit', '1'])).result, page);
  assert.equal(page.rows[0].ref, ref);
  assert.equal((await command(['get', ref])).result.sections.request.preview[0].value, 'false');
  for (const [flag, side, pointer, value] of [['--payload', 'request', '/important', 'false'],
    ['--response', 'response', '/error', 'invalid']] as const) {
    const result = await command(['get', ref, flag, '--select', pointer]);
    assert.deepEqual(result.result.sections, { [side]: { body: [{ pointer, value }] } });
  }
  const details = (await command(['get', ref, '--headers', '--timing', '--initiator'])).result.sections;
  assert.equal(details.initiator.source.line, 12);
  assert.equal(details.timing.loadendMs, 52);
  assert.equal(details.headers.request[0].name, 'content-type');
  assert.equal((await command(['waterfall'])).result.rows[0].offsetMs, 0);
  assert.equal(state.presses, 1);
  assert((await command(['stop'])).result.stopped);
  const change = await command(['watch', '--since', before.cursor]);
  assert.equal(change.op, 'network watch');
  assert.deepEqual(change.result.row, page.rows[0]);
  assert((await command(clear)).result.cleared);
  assert.equal((await command(['get', ref], 1)).code, 'STALE_REF');
  assert.equal((await command(['wait', '--since', before.cursor], 1)).code, 'STALE_CURSOR');
  assert.equal(calls.filter(c => c.action === 'clear').length, 1);
});

test('target asserts the live binding, metadata cannot grant or clear details, other owners fail', async t => {
  const { root, home, command, target, context, calls } = await setup(t);
  const other = await install(t, root, 'ios');
  await hosted(t, home, project(t), 'list');
  await command(start);
  assert.equal((await command(['list'], 2)).code, 'AMBIGUOUS_COMMAND');
  assert.equal((await command(['list', '--target', other.item.installationId], 1)).code, 'STALE_TARGET');
  assert((await command(['list', '--target', target.targetId])).ok);
  process.env.RNBOX_CONTEXT = await bind({ ...target, networkInspector: false });
  assert.equal((await command(['list', '--target', target.targetId], 1)).code, 'UNSUPPORTED');
  assert.deepEqual((await command(['clear'])).result, exampleResults().network);
  process.env.RNBOX_CONTEXT = await bind(target);
  for (const args of [['list', '--failed'], ['stop'], clear])
    assert.equal((await command(args, 1)).code, 'SESSION_BUSY');
  process.env.RNBOX_CONTEXT = context;
  unlinkSync(join(home, 'contexts', key(root), context + '.json'));
  assert.equal((await command([...clear, '--target', target.targetId], 1)).code, 'CONTEXT_LOST');
  assert.deepEqual(calls.map(c => c.action), ['start', 'list']);
});

test('watch resumes a rejected busy poll at the same cursor without losing a row', async t => {
  const { command, state, calls } = await setup(t);
  const { cursor } = (await command(start)).result;
  state.visible = true;
  state.active = false;
  state.rejectNextPoll = true;
  const change = await command(['watch', '--since', cursor]);
  assert.equal(change.result.row.status, 422);
  const polls = calls.filter(c => c.action === 'list');
  assert.equal(polls.length, 2);
  assert.deepEqual(polls[1], polls[0]);
  await command(clear);
});

for (const mode of ['SIGINT', 'closed pipe', 'loss']) {
  test('watch streams JSONL and releases only its reader on ' + mode, async t => {
    const { root, state, calls, command } = await setup(t);
    const { cursor } = (await command(start)).result;
    state.visible = true;
    const proc = spawn(process.execPath, [bin, 'network', 'watch', '--since', cursor, '--json'], { cwd: root, env: { ...process.env }, timeout: 8000 });
    t.after(() => { if (proc.exitCode === null) proc.kill(); });
    let err = '';
    proc.stderr.setEncoding('utf8').on('data', chunk => err += chunk);
    const closed = once(proc, 'close');
    const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
    if (mode === 'closed pipe') proc.stdout.destroy();
    else {
      const first = JSON.parse((await lines.next()).value!);
      assert.equal(first.op, 'network watch', first.code ?? 'missing op');
      assert.equal(first.result.row.status, 422);
      assert(first.result.cursor);
      if (mode === 'SIGINT') {
        // The bridge accepts one request at a time. A watch poll can win
        // the slot before the CLI dispatches the press. Never retry an unknown write.
        for (let attempt = 1; ; attempt++) {
          const run = await child(root, [bin, 'press', '--test-id', 'save', '--json']);
          assert.equal(run.err, '');
          const result = JSON.parse(run.out);
          if (attempt < 3 && run.exit === 1 && result.code === 'BUSY' && result.outcome === 'rejected') {
            assert.equal(state.presses, 0);
            continue;
          }
          assert.equal(run.exit, 0, result.code);
          assert.equal(result.ok, true);
          break;
        }
        assert.equal(state.presses, 1);
        proc.kill('SIGINT');
      } else {
        state.lost = 1;
        const failure = JSON.parse((await lines.next()).value!);
        assert.equal(failure.code, 'EVENTS_LOST');
        assert.match(failure.hint, /неполная/);
      }
      const end = await lines.next();
      assert(end.done, end.done ? undefined : JSON.parse(end.value).code ?? 'unexpected watch row');
    }
    assert.deepEqual(await closed, [mode === 'SIGINT' ? 130 : 1, null]);
    assert.equal(err, '');
    assert(calls.some(c => c.action === 'list'));
    assert(!calls.some(c => c.action === 'stop' || c.action === 'clear'));
    state.lost = 0;
    assert.equal((await command(['list'])).result.rows.length, 1);
    await command(clear);
  });
}

test('private inputs are absent from filters and refusals, an unknown mutation is never retried', async t => {
  const { root, command, state, calls } = await setup(t);
  await command(start);
  const timeout = await command(['watch', '--timeout-ms', '450'], 1);
  assert.equal(timeout.code, 'TIMEOUT');
  assert.equal(timeout.outcome, 'rejected');
  state.visible = true;
  const marker = 'PRIVATE-' + randomUUID();
  const page = await command(['list', '--url', marker]);
  assert.deepEqual(page.result.rows, []);
  const ref = (await command(['list'])).result.rows[0].ref;
  for (const [args, code] of [
    [['get', ref, '--payload', '--select', '/' + marker], 'SECURE'],
    [['get', marker], 'STALE_REF'], [['watch', '--since', marker], 'STALE_CURSOR'],
  ] as const) {
    const error = await command([...args], 1);
    assert.equal(error.code, code);
    const text = await child(root, [bin, 'network', ...args]);
    assert.equal(text.exit, 1);
    assert(!(JSON.stringify(error) + text.out + text.err).includes(marker));
  }
  state.ignoreClear = true;
  const failure = await command([...clear, '--timeout-ms', '350'], 1);
  assert.equal(failure.outcome, 'unknown');
  assert.match(failure.hint, /Не повторяйте/);
  assert.equal(calls.filter(c => c.action === 'clear').length, 1);
});

test('the installed network recipe executes only reviewed commands and reads a capture started by the SDK', async t => {
  const { root, command, state } = await setup(t);
  const guide = (await cli(root, ['skills', 'network'])).result.markdown as string;
  const status = (await cli(root, ['status'])).result;
  assert(status.capabilities.network && status.capabilities.inspect && status.capabilities.press);
  assert.equal(status.networkInspector.policy, 'relay');
  const lines = [...guide.matchAll(/^```sh\n([\s\S]*?)\n```$/gm)].flatMap(m => m[1]!.split('\n'));
  const variables = new Map<string, string>();
  async function run(expected: string) {
    assert.equal(lines.shift(), 'rnbox ' + expected + ' --json');
    const args = expected.split(' ').map(arg => variables.get(arg) ?? arg);
    return (await cli(root, args)).result;
  }
  const sdk = await child(root, ['--input-type=module', '-e', `
    import { connect } from '${new URL('../src/index.js', import.meta.url).href}';
    const app = await connect();
    try { await app.networkInspector.start({ capture: 'details', policy: 'relay' }); }
    finally { await app.close(); }
  `]);
  assert.equal(sdk.exit, 0);
  assert.equal(sdk.err, '');
  assert.deepEqual((await command(['list'])).result.rows, []);
  await command(clear);
  await run('network start --capture details --policy relay');
  variables.set('"$cursor"', (await run('network list --method PATCH --url /tasks/101')).cursor);
  await run('press --test-id save');
  const row = await run('network wait --since "$cursor" --method PATCH --url /tasks/101 --timeout-ms 5000');
  variables.set('"$ref"', row.ref);
  assert.equal(row.status, 422);
  const sent = await run('network get "$ref" --payload --select /important --timeout-ms 5000');
  const received = await run('network get "$ref" --response --select /error --timeout-ms 5000');
  assert.equal(sent.sections.request.body[0].value, 'false');
  assert.equal(received.sections.response.body[0].value, 'invalid');
  assert.equal((await run('network get "$ref" --initiator')).sections.initiator.source.line, 12);
  assert.equal((await run('network waterfall')).rows.length, 1);
  assert((await run('network stop')).stopped);
  assert((await run('network clear --details')).cleared);
  assert.equal(state.presses, 1);
  assert.deepEqual(lines, []);
});

test('a press waits for the in-flight inspector read before inspect and dispatches once', async t => {
  const { root, state, command } = await setup(t);
  await command(start);
  const hold = state.hold = Promise.withResolvers<void>();
  const read = command(['list']);
  await hold.promise;
  const action = await cli(root, ['press', '--test-id', 'save']);
  await read;
  assert(action.ok);
  assert.equal(state.presses, 1);
  await command(clear);
});

for (const platform of ['android', 'ios'] as const) {
  test(platform + ' v4 CLI and SDK share action evidence, metrics and one request across processes', async t => {
    const { root, state, calls, command } = await setup(t, platform);
    const status = (await cli(root, ['status'])).result;
    assert.equal(status.bridgeVersion, 4);
    assert(status.networkInspector.extensions.correlation.ready);
    const { cursor } = (await command([...start, '--extensions', 'correlation,transport'])).result;
    const action = (await cli(root, ['press', '--test-id', 'save'])).result;
    assert.equal(action.handlerDelivered, 'unknown');
    assert(action.actionId);
    const filter = ['--action', action.actionId, '--since', cursor];
    const { ref } = (await command(['wait', ...filter, '--method', 'PATCH'])).result;
    const args = ['get', ref, '--timing', '--correlation', '--transport'];
    const details = (await command(args)).result;
    const sdk = await child(root, ['--input-type=module', '-e', `
      import { connect } from '${new URL('../src/index.js', import.meta.url).href}';
      const app = await connect();
      try {
        console.log(JSON.stringify(await app.networkInspector.get(process.argv[1], {
          include: ['timing', 'correlation', 'transport']
        })));
      } finally { await app.close(); }
    `, ref]);
    assert.equal(sdk.exit, 0);
    assert.deepEqual(details, JSON.parse(sdk.out));
    assert.equal(details.sections.correlation.nodes[0].actionId, action.actionId);
    const source = platform === 'android' ? 'okhttp' : 'urlSession';
    assert.equal(details.sections.transport.transactions[0].metrics[0].source, source);
    const text = await child(root, [bin, 'network', ...args]);
    for (const value of [source, 'proxy', 'synchronousHandler', 'temporal', 'contextLost', 'observedThroughMs'])
      assert(text.out.includes(value));
    const page = (await command(['list', ...filter])).result;
    assert(!JSON.stringify(page).includes(action.actionId));
    assert.equal(page.rows[0].ref, ref);
    assert.deepEqual((await command(['list', '--action', randomUUID()])).result.rows, []);
    assert.equal((await command(['waterfall', ...filter])).result.rows.length, 1);
    assert(!('correlation' in (await command(['get', ref])).result.sections));
    state.pending = true;
    const pending = (await command(['get', ref, '--transport', '--timeout-ms', '350'])).result;
    assert.equal(pending.sections.transport.state, 'pending');
    state.pending = false;
    await command(['stop']);
    assert.equal((await command(['watch', ...filter])).result.row.ref, ref);
    state.hidden = true;
    assert.deepEqual((await command(['get', ref, '--transport'])).result.sections, {});
    assert.deepEqual((await command(['list', ...filter])).result.rows, []);
    state.inject = true;
    assert.equal((await command(['get', ref, '--transport'], 1)).code, 'BAD_RESPONSE');
    assert.equal(state.presses, 1);
    assert.equal(calls.filter(c => c.action === 'start').length, 1);
    await command(clear);
  });
}

test('v3 refuses an extension request without starting or downgrading', async t => {
  const { calls, command } = await setup(t);
  assert.equal((await command([...start, '--extensions', 'transport'], 1)).code, 'UNSUPPORTED');
  assert.deepEqual(calls, []);
});
