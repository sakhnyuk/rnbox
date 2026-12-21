import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { AppError } from '@rnbox/client';
import { inspectorRequest, type InspectorCommand, type InspectorResult } from '@rnbox/client/embedded';
import { bind, connect } from '../src/app/index.js';
import { choose, installations, key, readConnection } from '../src/app/registry.js';
import { startListener } from '../src/embedded-cli/index.js';
import { child, environment, install } from './emb-cli-fixture.js';
import { networkFixture } from './emb-contract-network-fixture.js';
import { exampleResults } from './embedded-fixture.js';

const start = { capture: 'details', policy: 'relay' } as const;
type Handler = (command: InspectorCommand) => object | undefined;
async function setup(t: TestContext, options: { metadata?: Promise<void>; query?: string[]; headersOnly?: boolean } = {}) {
  const { root, home } = environment(t);
  const { item, dir, path } = await install(t, root);
  const { config, hello, ready, exchanges } = networkFixture('android', root);
  const route = config.installation.policy.networkInspector.routes[0]!;
  if (options.query) route.query = options.query;
  if (options.headersOnly) {
    for (const side of ['request', 'response'] as const) {
      route[side].pointers = [];
      ready[side] = { state: 'notRequested' };
    }
  }
  const targetId = item.installationId;
  const target = { project: root, targetId };
  const installation = { ...config.installation, installationId: targetId };
  writeFileSync(join(dir, 'installation.json'), JSON.stringify(installation));
  await startListener(item);
  const { port, token, serverToken } = readConnection(targetId);
  const calls: InspectorCommand[] = [];
  let handle: Handler | undefined;
  async function attach() {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/embedded', {
      headers: { authorization: 'Bearer ' + token, origin: 'rnbox://embedded' },
    });
    t.after(() => ws.terminate());
    const [first] = await once(ws, 'message');
    assert.deepEqual(JSON.parse(first.toString()), { serverToken, version: 5 });
    ws.send(JSON.stringify({ ...hello, installationId: targetId }));
    ws.on('message', async data => {
      const frame = JSON.parse(data.toString());
      if (frame.command.op === 'network') {
        if (options.metadata) await options.metadata;
        ws.send(JSON.stringify({ id: frame.id, ok: true, result: exampleResults().network }));
        return;
      }
      const { id, command } = inspectorRequest.parse(frame);
      calls.push(command);
      const { action, captureId, generation } = command;
      const answer = handle ? handle(command) :
        command.action === 'list' ? { mode: command.mode, rows: [ready], through: 3, next: 3,
          hasMore: false, lost: 0, dropped: 0, evicted: 0, active: true } :
        command.action === 'get' ? exchanges.preview.response.result : exchanges[command.action].response.result;
      if (answer) ws.send(JSON.stringify({ id, ok: true, result: { ...answer, action, captureId, generation } }));
    });
    return ws;
  }
  const socket = await attach();
  return { root, home, target, calls, path, ready, socket, attach, exchanges, set(fn?: Handler) { handle = fn; } };
}

test('listener holds one claim across process exits and enforces each binding on every read', async t => {
  const { home, target, root, calls } = await setup(t);
  const a = await bind(target);
  const b = await bind(target);
  const reduced = await bind({ ...target, networkInspector: false });
  process.env.RNBOX_CONTEXT = a;
  async function invoke(expression: string) {
    const run = await child(root, ['--input-type=module', '-e', `
      import { connect } from '${new URL('../src/app/index.js', import.meta.url).href}';
      const app = await connect();
      console.log(JSON.stringify(await app.networkInspector.${expression}));
      await app.close();
    `]);
    assert.equal(run.exit, 0, run.err);
    assert(!run.out.includes(a));
    assert.equal(run.err, '');
    return JSON.parse(run.out);
  }
  await invoke("start({ capture: 'details', policy: 'relay' })");
  const { rows: [row] } = await invoke('list()');
  const other = await connect({ ...target, contextId: b });
  const rebound = await bind({ ...target, contextId: reduced, networkInspector: true });
  const limited = await connect({ ...target, contextId: rebound });
  assert.equal((await limited.status()).networkInspector, undefined);
  await limited.close();
  const low = await connect({ ...target, contextId: reduced, networkInspector: true, testData: true });
  assert.equal((await low.status()).networkInspector, undefined);
  await assert.rejects(low.networkInspector.get(row.ref), { code: 'UNSUPPORTED' });
  const net = other.networkInspector;
  for (const call of [() => net.start(start), () => net.get(row.ref), () => net.stop(), () => net.clear({ details: true })])
    await assert.rejects(call(), { code: 'SESSION_BUSY' });
  assert.deepEqual(await other.network('clear'), exampleResults().network);
  assert.equal(calls.length, 2);
  const own = await connect(target);
  assert.equal((await own.networkInspector.get(row.ref)).sections.request?.preview?.[0]?.value, 'false');
  unlinkSync(join(home, 'contexts', key(root), a + '.json'));
  await assert.rejects(own.networkInspector.get(row.ref), { code: 'SECURE' });
  await assert.rejects(connect({ project: root }), { code: 'CONTEXT_LOST' });
  assert.equal(calls.length, 3);
  await Promise.all([other.close(), low.close(), own.close()]);
});

test('temporary clients never share access, close clears and a reused row id cannot revive a ref', async t => {
  const { target, calls } = await setup(t);
  const one = await connect(target), two = await connect(target);
  await one.networkInspector.start(start);
  const { cursor, rows } = await one.networkInspector.list();
  await assert.rejects(two.networkInspector.get(rows[0]!.ref), { code: 'SESSION_BUSY' });
  await one.close();
  assert.equal(calls.at(-1)?.action, 'clear');
  await two.networkInspector.start(start);
  await assert.rejects(two.networkInspector.get(rows[0]!.ref), { code: 'STALE_REF' });
  await assert.rejects(two.networkInspector.list({ since: cursor }), { code: 'STALE_CURSOR' });
  await two.networkInspector.stop();
  await two.networkInspector.clear({ details: true });
  await two.close();
  assert.deepEqual(calls.map(c => c.action), ['start', 'list', 'clear', 'start', 'stop', 'clear']);
});

test('uncertain start remains owned, a late reply never satisfies another call, reconnect invalidates refs', async t => {
  const { target, calls, set, socket, attach } = await setup(t);
  const own = await connect(target);
  const net = own.networkInspector;
  set(() => undefined);
  const frame = once(socket, 'message');
  await assert.rejects(net.start({ ...start, timeoutMs: 150 }), { code: 'TIMEOUT', outcome: 'unknown' });
  const [data] = await frame;
  const { id, command } = inspectorRequest.parse(JSON.parse(data.toString()));
  await sleep(15);
  await assert.rejects(net.start(start), { code: 'SESSION_BUSY' });
  socket.send(JSON.stringify({ id, ok: true, result: { captureId: command.captureId, generation: command.generation,
    action: 'start', cursor: 0 } }));
  set();
  const { rows } = await net.list();
  assert.deepEqual(calls.map(c => c.action), ['start', 'list']);
  socket.close();
  await once(socket, 'close');
  await attach();
  await net.start(start);
  await assert.rejects(net.get(rows[0]!.ref), { code: 'STALE_REF' });
  await own.close();
});

test('data outside the installed rule is rejected before IPC even for the owner', async t => {
  const { target, set, ready } = await setup(t);
  const own = await connect(target);
  const net = own.networkInspector;
  await net.start(start);
  const ref = (await net.list()).rows[0]!.ref;
  const marker = 'private-marker';
  for (const sections of [
    { request: { body: [{ pointer: '/notes', value: marker }] } },
    { query: [{ name: 'notes', value: marker }] },
    { headers: { request: [{ name: 'x-private', value: marker }], response: [] } },
  ]) {
    set(() => ({ row: ready, sections }));
    await assert.rejects(net.get(ref, { include: ['request', 'headers'] }),
      e => e instanceof AppError && e.code === 'BAD_RESPONSE' && !JSON.stringify(e).includes(marker));
  }
  set(() => ({ row: { ...ready, url: 'https://other.invalid/path' }, sections: {} }));
  await assert.rejects(net.get(ref), { code: 'BAD_RESPONSE' });
  set();
  await own.close();
});

test('loss is visible on empty or fully filtered pages, wait excludes earlier starts, abort releases IPC', async t => {
  const { target, set, ready } = await setup(t);
  const own = await connect(target);
  const net = own.networkInspector;
  const { cursor: startCursor } = await net.start(start);
  const { cursor } = await net.list();
  const base = { mode: 'changes', active: true, dropped: 0, evicted: 1, lost: 2, next: 3, through: 3, hasMore: false };
  for (const rows of [[], [ready]]) {
    set(() => ({ ...base, rows }));
    const options = { since: startCursor, method: 'POST' };
    await assert.rejects(net.wait(options), { code: 'EVENTS_LOST' });
    await assert.rejects(net.watch(options)[Symbol.asyncIterator]().next(), { code: 'EVENTS_LOST' });
  }
  set(() => ({ ...base, lost: 0, dropped: 1, rows: [] }));
  await assert.rejects(net.wait({ since: startCursor }), { code: 'EVENTS_LOST' });
  set(() => ({ ...base, lost: 0, next: 6, through: 6, rows: [
    { ...ready, seq: 4 }, { ...ready, seq: 6, startSeq: 5, id: 2, status: 503 },
  ] }));
  const match = await net.wait({ since: cursor, status: '5xx', failed: true, slowerThanMs: 10, url: '/tasks' });
  assert.equal(match.status, 503);
  assert.equal((await net.wait({ since: cursor })).status, 503);
  const cancel = new AbortController();
  const pending = Promise.withResolvers<void>();
  set(() => {
    pending.resolve();
    return { ...base, rows: [], lost: 0 };
  });
  const read = net.watch({ since: cursor, signal: cancel.signal })[Symbol.asyncIterator]().next();
  await pending.promise;
  await sleep(20);
  assert.deepEqual(await own.network(), exampleResults().network);
  cancel.abort();
  await assert.rejects(read, { code: 'ABORTED' });
  set();
  await own.close();
});

test('close interrupts an outstanding temporary read, clears it and lets the next owner start', async t => {
  const { target, set, calls } = await setup(t);
  const app = await connect(target);
  await app.networkInspector.start(start);
  const sent = Promise.withResolvers<void>();
  set(q => {
    if (q.action === 'list') {
      sent.resolve();
      return;
    }
    return { cleared: true };
  });
  const pending = assert.rejects(app.networkInspector.list(), { code: 'ABORTED' });
  await sent.promise;
  await app.close();
  await pending;
  set();
  const next = await connect(target);
  await next.networkInspector.start(start);
  await next.close();
  assert.deepEqual(calls.map(c => c.action), ['start', 'list', 'clear', 'start', 'clear']);
});

test('snapshot pagination, waiting for a projected body and waterfall stay in one capture', async t => {
  const { target, set, ready, exchanges } = await setup(t);
  const app = await connect(target);
  const net = app.networkInspector;
  const capture = await net.start(start);
  const second = { ...ready, id: 2, startSeq: 4, seq: 5, status: 200, ms: 48 };
  const page = { mode: 'snapshot', active: true, through: 5, lost: 0, dropped: 0, evicted: 0 };
  set(q => {
    assert(q.action === 'list');
    if (!q.after) return { ...page, next: 1, hasMore: true, rows: [ready] };
    assert.equal(q.through, 5);
    assert.equal(q.after, 1);
    return { ...page, next: 5, hasMore: false, rows: [second] };
  });
  const firstPage = await net.list({ limit: 1 });
  assert(firstPage.hasMore);
  assert.equal((await net.list({ since: firstPage.cursor })).rows[0]?.status, 200);
  assert.equal((await net.list({ status: 200 })).rows.length, 1);
  const { rows } = await net.waterfall();
  assert.deepEqual(rows.map(r => r.offsetMs), [0, 8]);
  assert.deepEqual(rows[0]?.overlaps, [rows[1]?.ref]);
  set(q => {
    assert(q.action === 'list');
    return q.after ? { ...page, next: 5, hasMore: false, rows: [{ ...second, id: 1 }] } :
      { ...page, next: 1, hasMore: true, rows: [ready] };
  });
  await assert.rejects(net.list(), { code: 'BAD_RESPONSE' });
  await assert.rejects(net.list({ since: firstPage.cursor }), { code: 'BAD_RESPONSE' });
  let reads = 0;
  set(() => ++reads < 3 ? { row: { ...ready, response: { state: 'pending' } }, sections: {} } :
    exchanges.select.response.result);
  const ref = firstPage.rows[0]!.ref;
  const selection = { section: 'response', select: '/error' } as const;
  assert.equal((await net.get(ref, selection)).response.state, 'pending');
  const data = await net.get(ref, { ...selection, timeoutMs: 1000 });
  assert.equal(data.sections.response?.body?.[0]?.value, 'invalid');
  assert.equal(reads, 3);
  set();
  await net.stop(capture.id);
  await app.close();
});

test('wait without a cursor takes a head, watch includes earlier starts and preserves body transitions', async t => {
  const { target, set, ready } = await setup(t);
  const app = await connect(target);
  const net = app.networkInspector;
  const { cursor } = await net.start(start);
  const page = { active: false, lost: 0, evicted: 0, dropped: 0, hasMore: false };
  set(q => {
    assert(q.action === 'list');
    const { mode, after } = q;
    if (mode === 'head') return { ...page, mode, rows: [], next: 1, through: 1 };
    if (after === 1) return { ...page, mode, rows: [ready, { ...ready, startSeq: 4, seq: 5, id: 2, status: 200 }],
      next: 5, through: 5 };
    const log = [{ ...ready, response: { state: 'pending' }, seq: 2 }, ready];
    const rows = log.filter(row => row.seq > after).slice(0, q.limit);
    const next = rows.at(-1)?.seq ?? 3;
    return { ...page, mode, next, through: 3, rows, hasMore: next < 3 };
  });
  assert.equal((await net.wait()).status, 200);
  const observed = [];
  for await (const { row } of net.watch({ since: cursor })) observed.push(row.response.state);
  assert.deepEqual(observed, ['pending', 'ready']);
  set();
  await app.close();
});

test('context peers cannot mutate a replacement generation using a previous client', async t => {
  const { target, calls } = await setup(t);
  const contextId = await bind(target);
  const one = await connect({ ...target, contextId });
  const two = await connect({ ...target, contextId });
  await one.networkInspector.start(start);
  await two.networkInspector.clear({ details: true });
  await two.networkInspector.start(start);
  await assert.rejects(one.networkInspector.stop(), { code: 'STALE_REF' });
  await assert.rejects(one.networkInspector.clear({ details: true }), { code: 'STALE_REF' });
  await two.networkInspector.clear({ details: true });
  assert.deepEqual(calls.map(c => c.action), ['start', 'clear', 'start', 'clear']);
  await one.close();
  await two.close();
});

test('a narrower connect, policy drift and switching explicit targets cannot transfer a grant', async t => {
  const { target, root, home, calls, path } = await setup(t);
  const contextId = await bind(target);
  const secondary = await install(t, root);
  const second = networkFixture('android', root).config.installation;
  writeFileSync(join(secondary.dir, 'installation.json'), JSON.stringify({
    ...second, installationId: secondary.item.installationId,
  }));
  const targets = installations(home).map(item => ({ mode: 'embedded' as const, item }));
  const selected = choose(home, root, { contextId, targetId: secondary.item.installationId }, targets);
  assert.equal(selected.networkInspector, false);
  const low = await connect({ ...target, contextId, networkInspector: false });
  await assert.rejects(low.networkInspector.start(start), { code: 'UNSUPPORTED' });
  const app = await connect({ ...target, contextId });
  await app.networkInspector.start(start);
  const changed = { ...second, installationId: target.targetId };
  changed.policy.networkInspector.name = 'other';
  writeFileSync(join(home, 'embedded/installations', target.targetId, 'installation.json'), JSON.stringify(changed));
  await assert.rejects(app.networkInspector.list(), { code: 'SECURE' });
  assert.equal(existsSync(path), false, 'revoked listener still accepts IPC');
  assert.equal(calls.length, 1);
  await app.close();
  await low.close();
});

for (const otherReader of [false, true]) {
  test('temporary close drains a metadata command from ' + (otherReader ? 'another client' : 'its own client'), async t => {
    const gate = Promise.withResolvers<void>();
    const { target, calls, socket } = await setup(t, { metadata: gate.promise });
    const owner = await connect(target);
    const next = await connect(target);
    await owner.networkInspector.start(start);
    const frame = once(socket, 'message');
    const pending = (otherReader ? next : owner).network();
    await frame;
    const closing = owner.close();
    const release = setTimeout(() => gate.resolve(), 40);
    try {
      await closing;
      assert.deepEqual(await pending, exampleResults().network);
      await next.networkInspector.start(start);
      await next.close();
      assert.deepEqual(calls.map(q => q.action), ['start', 'clear', 'start', 'clear']);
    } finally {
      clearTimeout(release);
      gate.resolve();
      await pending.catch(() => {});
    }
  });
}

test('close never resends an explicit clear whose acknowledgement is still outstanding', async t => {
  const { target, calls, set } = await setup(t);
  const owner = await connect(target);
  await owner.networkInspector.start(start);
  const sent = Promise.withResolvers<void>();
  set(() => {
    sent.resolve();
    return calls.length > 2 ? { cleared: true } : undefined;
  });
  const clear = assert.rejects(owner.networkInspector.clear({ details: true, timeoutMs: 200 }),
    { outcome: 'unknown' });
  await sent.promise;
  await owner.close();
  await clear;
  assert.deepEqual(calls.map(q => q.action), ['start', 'clear']);
});

for (const replace of [false, true]) {
  test('watch validates ownership on resume after ' + (replace ? 'cross-process replacement' : 'local clear'), async t => {
    const { root, target, ready, set, calls } = await setup(t);
    process.env.RNBOX_CONTEXT = await bind(target);
    const app = await connect(target);
    const net = app.networkInspector;
    const { cursor } = await net.start(start);
    const log = [ready, { ...ready, id: 2, startSeq: 4, seq: 5 }];
    set(q => {
      if (q.action === 'start') return { cursor: 0 };
      if (q.action === 'clear') return { cleared: true };
      assert(q.action === 'list');
      const rows = log.filter(row => row.seq > q.after).slice(0, q.limit);
      const next = rows.at(-1)?.seq ?? 5;
      return { mode: 'changes', active: true, rows, next, through: 5, hasMore: next < 5, lost: 0, evicted: 0, dropped: 0 };
    });
    const watch = net.watch({ since: cursor })[Symbol.asyncIterator]();
    assert.equal((await watch.next()).value.row.status, 422);
    if (replace) {
      const run = await child(root, ['--input-type=module', '-e', `
        import { connect } from '${new URL('../src/app/index.js', import.meta.url).href}';
        const app = await connect();
        await app.networkInspector.clear({ details: true });
        await app.networkInspector.start({ capture: 'details', policy: 'relay' });
        await app.close();
      `]);
      assert.equal(run.exit, 0, run.err);
    } else await net.clear({ details: true });
    await assert.rejects(watch.next(), { code: 'STALE_CURSOR' });
    assert.equal(calls.filter(q => q.action === 'list').length, 1);
    await app.close();
  });
}

test('headers-only routes retain allowed pairs without exposing either body or a redirected response', async t => {
  const { target, set, ready } = await setup(t, { query: ['page'], headersOnly: true });
  const app = await connect(target);
  const net = app.networkInspector;
  await net.start(start);
  const [row] = (await net.list()).rows;
  assert(row);
  assert.deepEqual(row.request, { state: 'notRequested' });
  assert.deepEqual(row.response, { state: 'notRequested' });
  const get = () => net.get(row.ref, { include: ['headers', 'request', 'response'] });
  const allowed = [{ name: 'content-type', value: 'application/json' }];
  const sections = { query: [{ name: 'page', value: '2' }], headers: { request: allowed, response: allowed } };
  set(() => ({ row: ready, sections }));
  assert.deepEqual((await get()).sections, sections);
  set(() => ({ row: ready, sections: {} }));
  await assert.rejects(net.get(row.ref, { section: 'request', select: '/important' }), { code: 'SECURE' });
  for (const side of ['request', 'response'] as const) {
    for (const state of ['denied', 'notRequested']) {
      const info = state === 'denied' ? { state } : { state, size: { method: 'utf8', bytes: 0 } };
      set(() => ({ row: { ...ready, [side]: info }, sections }));
      await assert.rejects(get(), { code: 'BAD_RESPONSE' });
    }
    set(() => ({ row: ready, sections: { ...sections, headers: { ...sections.headers,
      [side]: [{ name: 'accept', value: 'application/json' }] } } }));
    await assert.rejects(get(), { code: 'BAD_RESPONSE' });
  }
  set(() => ({ row: ready, sections: { query: [{ name: 'other', value: '2' }] } }));
  await assert.rejects(get(), { code: 'BAD_RESPONSE' });
  set();
  await app.close();
});

for (const side of ['request', 'response', 'query'] as const) {
  test('deny ' + side + ' data even for configured names, preserving empty and unsupported bodies', async t => {
    const { target, set, ready } = await setup(t, { query: ['page'] });
    const app = await connect(target);
    const net = app.networkInspector;
    await net.start(start);
    const ref = (await net.list()).rows[0]!.ref;
    const direction = side === 'query' ? 'request' : side;
    const sections = side === 'query' ? { query: [{ name: 'page', value: 'canary' }] } :
      { headers: { request: [], response: [], [side]: [{ name: 'content-type', value: 'application/json' }] } };
    const get = () => net.get(ref, { include: ['headers', 'request'] });
    for (const state of ['unsupported', 'empty', 'denied', 'notRequested']) {
      set(() => ({ row: { ...ready, [direction]: { state } }, sections }));
      if (state === 'denied' || state === 'notRequested') await assert.rejects(get(), { code: 'BAD_RESPONSE' });
      else assert.deepEqual((await get()).sections, sections);
    }
    set();
    await app.close();
  });
}

test('unknown metadata write is not replayed while temporary cleanup waits for its deadline', async t => {
  const gate = Promise.withResolvers<void>();
  const { target, calls, socket } = await setup(t, { metadata: gate.promise });
  const owner = await connect(target);
  const next = await connect(target);
  await owner.networkInspector.start(start);
  const frame = once(socket, 'message');
  let writes = 0;
  socket.on('message', data => { if (JSON.parse(data.toString()).command.op === 'network') writes++; });
  const pending = assert.rejects(owner.network('clear', { timeoutMs: 150 }), { code: 'TIMEOUT', outcome: 'unknown' });
  await frame;
  await owner.close();
  await pending;
  gate.resolve();
  await next.networkInspector.start(start);
  await next.close();
  assert.equal(writes, 1);
  assert.deepEqual(calls.map(q => q.action), ['start', 'clear', 'start', 'clear']);
});

test('closing after dispatch of start clears the uncertain temporary capture once', async t => {
  const { target, calls, set } = await setup(t);
  const owner = await connect(target);
  const sent = Promise.withResolvers<void>();
  set(q => {
    if (q.action === 'start') {
      sent.resolve();
      return;
    }
    return { cleared: true };
  });
  const pending = assert.rejects(owner.networkInspector.start(start), { outcome: 'unknown' });
  await sent.promise;
  await owner.close();
  await pending;
  assert.deepEqual(calls.map(q => q.action), ['start', 'clear']);
  assert.equal(calls[0]!.captureId, calls[1]!.captureId);
  set();
  const next = await connect(target);
  await next.networkInspector.start(start);
  await next.close();
});

test('watch skips long filtered runs in batches and revalidates the unconsumed tail', async t => {
  const { target, calls, ready, set } = await setup(t);
  const app = await connect(target);
  const { cursor } = await app.networkInspector.start(start);
  const log = Array.from({ length: 50 }, (_, i) =>
    ({ ...ready, id: i + 1, startSeq: i + 1, seq: i + 1, status: i < 48 ? 200 : 422 }));
  set(q => {
    assert(q.action === 'list');
    if (q.after) assert.equal(q.through, log.length);
    const rows = log.slice(q.after, q.after + q.limit);
    const next = q.after + rows.length;
    return { mode: 'changes', rows, next, through: log.length, hasMore: next < log.length,
      lost: 0, evicted: 0, dropped: 0, active: false };
  });
  const iter = app.networkInspector.watch({ since: cursor, failed: true })[Symbol.asyncIterator]();
  const first = await iter.next();
  const requests = calls.length;
  const second = await iter.next();
  assert.equal(calls.length, requests + 1);
  assert(requests < 10);
  assert.notEqual(first.value.row.ref, second.value.row.ref);
  assert.equal((await iter.next()).done, true);
  set();
  await app.close();
});
