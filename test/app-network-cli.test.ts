import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { bind } from '../src/app/index.js';
import { bin, child, cli, environment, hosted, install } from './emb-cli-fixture.js';
import { project } from './fixture.js';

const start = ['network', 'start', '--extensions', 'correlation'];

test('unavailable extensions fail before a write and ordinary history needs no context', async t => {
  const { root } = environment(t);
  const local = await install(t, root);
  assert.equal((await cli(root, start, 1)).code, 'UNSUPPORTED');
  assert.deepEqual(local.calls, []);
  assert.deepEqual((await cli(root, ['network'])).result, local.results.network);
});

test('Hosted names and explicit read or clear retain their meaning, ambiguous commands fail globally', async t => {
  const { home, root } = environment(t);
  const remote = await hosted(t, home, root, 'list');
  process.env.RNBOX_CONTEXT = await bind({ project: root, session: 'list' });
  const outside = project(t);
  for (const name of ['list', 'watch', 'wait', 'waterfall', 'stop', 'clear', 'read', 'start', 'get']) {
    if (name !== 'list') assert((await remote.client.request({ op: 'create', name, project: project(t) })).ok);
    const before = remote.calls.length;
    if (name === 'start' || name === 'get') assert((await cli(outside, ['network', name])).network);
    else {
      const failure = await cli(outside, ['network', name], 2);
      assert.equal(failure.code, 'AMBIGUOUS_COMMAND');
      assert(failure.hint.includes('network ' + name + ' read'));
      assert.equal(remote.calls.length, before);
    }
    for (const mode of ['read', 'clear']) assert((await cli(outside, ['network', name, mode])).network);
  }
  for (const args of [start, ['network', 'list', '--failed']])
    assert.equal((await cli(root, args, 1)).code, 'UNSUPPORTED');
});

test('invalid syntax never echoes argument values or falls back to Hosted', async t => {
  const { root } = environment(t);
  const marker = 'PRIVATE-' + randomUUID();
  for (const args of [
    ['get', marker, '--select', '/secret'], ['get', 'clear', '--payload', '--target', marker], ['get', marker, '--select', '/x', '--response', '--payload'],
    ['list', '--status', marker], ['list', '--failed', '--failed', '--url', marker],
    ['clear', '--details', '--session', marker], ['start', '--capture', marker, '--policy', 'relay'],
    ['stop', '--details', '--target', marker], ['get', marker, '--generation', '1', '--payload'],
  ]) {
    for (const flags of [[], ['--json']]) {
      const run = await child(root, [bin, 'network', ...args, ...flags]);
      assert.equal(run.exit, 2);
      assert(!(run.out + run.err).includes(marker));
      if (flags.length) {
        assert.equal(JSON.parse(run.out).code, 'INVALID_OPTIONS');
        assert.equal(run.err, '');
      }
    }
  }
});

test('inspector passes filters to SDK and preserves DTO values while escaping terminal controls', async t => {
  const { inspectNetwork } = await import('../src/app-cli/network.js');
  const { parse } = await import('../src/app-cli/parse.js');
  const { connect } = await import('../src/app/index.js');
  const { root } = environment(t);
  await install(t, root);
  const app = await connect({ project: root });
  t.after(() => app.close());
  const value = 'hello\r\n\x1b[2J\u009b\u202e\u2028\u2029';
  const row: import('@rnbox/client').NetworkSummary = { ref: 'ref', state: 'pending', method: 'PATCH', ms: 0,
    source: 'xhr', request: { state: 'empty' }, response: { state: 'pending' } };
  const page = { rows: [row], dropped: 0, lost: 0, evicted: 0, hasMore: false, cursor: 'abc' };
  app.networkInspector = {
    ...app.networkInspector,
    async list({ signal, ...options } = {}) {
      assert(signal);
      assert.deepEqual(options, { method: 'PATCH', status: '4xx', url: 'get', failed: true, pending: true,
        slowerThanMs: 1.5, since: 'stop', limit: 3, timeoutMs: 200 });
      return page;
    },
    async get(ref, options) {
      assert.equal(ref, 'ref');
      assert(!options?.timeoutMs);
      return { ...row, request: { state: 'ready' }, sections: { request: { state: 'ready', shape: [{ depth: 0, kind: 'string', value }] } } };
    },
  };
  async function run(args: string[], json: boolean) {
    const request = parse(['network', ...args]);
    assert(request?.op === 'networkInspector');
    const lines: string[] = [];
    await inspectNetwork(request, app, new AbortController().signal, json, async line => { lines.push(line); });
    assert.equal(lines.length, 1);
    assert.doesNotMatch(lines[0]!, /[\r\x1b\u009b\u202e\u2028\u2029]/u);
    return lines[0]!;
  }
  const filters = ['--url', 'get', 'list', '--pending', '--method=PATCH', '--status', '4xx', '--failed',
    '--slower-than', '1.5', '--since', 'stop', '--limit', '3', '--timeout-ms', '200'];
  assert.deepEqual(JSON.parse(await run(filters, true)).result, page);
  assert.match(await run(filters, false), /empty\tpending/);
  assert.equal(JSON.parse(await run(['get', 'ref'], true)).result.sections.request.shape[0].value, value);
  assert.match(await run(['get', 'ref'], false), /\\u001b/);
});

test('the CLI routes each extension and action filter only to the matching SDK option', async () => {
  const { parse } = await import('../src/app-cli/parse.js');
  const actionId = randomUUID();
  const options = (...args: string[]) => {
    const request = parse(['network', ...args]);
    assert(request?.op === 'networkInspector' && 'options' in request);
    return request.options;
  };
  assert.deepEqual(Reflect.get(options('start', '--extensions', 'transport,correlation'), 'extensions'), ['transport', 'correlation']);
  assert.deepEqual(options('get', 'ref', '--correlation', '--transport'), { include: ['correlation', 'transport'] });
  for (const verb of ['list', 'wait', 'watch', 'waterfall']) {
    assert.equal(Reflect.get(options(verb, '--action', actionId), 'actionId'), actionId);
  }
  for (const args of [
    ['list', '--action', 'bad'], ['wait', '--extensions', 'correlation'], ['get', 'ref', '--action', actionId],
    ['list', '--transport'], ['get', 'ref', '--correlation', '--select', '/x'],
    ['get', 'ref', '--transport', '--transport'], ['unknown', '--action', actionId],
    ...['', 'unknown', 'transport,', 'transport,transport'].map(raw => ['start', '--extensions', raw]),
  ]) assert.throws(() => parse(['network', ...args]), { code: 'INVALID_OPTIONS' });
});
