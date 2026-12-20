import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { requestV4, type ActionTicket } from '@rnbox/client/embedded';
import { bind, connect } from '../src/app/index.js';
import { installations, installationDirectory, key, readConnection } from '../src/app/registry.js';
import { startListener } from '../src/embedded-cli/index.js';
import { child, environment, install } from './emb-cli-fixture.js';
import { exampleResults } from './embedded-fixture.js';
import { traceFixture } from './emb-contract-trace-fixture.js';
import { project } from './fixture.js';

const start = { capture: 'details', policy: 'relay' } as const;
const save = { testID: 'save' };

async function setup(t: TestContext, platform: 'android' | 'ios' = 'android') {
  const { root, home } = environment(t);
  const { item, dir } = await install(t, root, platform);
  const { config, hello, result, correlation, transport } = traceFixture(platform, undefined, root);
  const target = { targetId: item.installationId, project: root };
  const record = { ...config.installation, installationId: item.installationId };
  const parent = installationDirectory(home, record);
  mkdirSync(parent, { mode: 0o700 });
  writeFileSync(join(dir, 'installation.json'), JSON.stringify(record));
  renameSync(dir, join(parent, item.installationId));
  const { processId } = await startListener(record);
  assert.deepEqual(await startListener(record), { started: false, processId });
  const { port, token, serverToken } = readConnection(item.installationId);
  const socket = new WebSocket('ws://127.0.0.1:' + port + '/embedded', {
    headers: { authorization: 'Bearer ' + token, origin: 'rnbox://embedded' },
  });
  t.after(() => socket.terminate());
  const [first] = await once(socket, 'message');
  assert.deepEqual(JSON.parse(first.toString()), { serverToken, version: 4 });
  socket.send(JSON.stringify({ ...hello, installationId: item.installationId }));
  const state = {
    rejectNextProof: false,
    onTicket: undefined as (() => void) | undefined,
    holdPress: undefined as ((release: () => void) => void) | undefined,
    holdList: undefined as ((release: () => void) => void) | undefined,
    tickets: [] as ActionTicket[], presses: 0, pending: false, gets: 0, lost: 0, evict: false,
    forged: false, ignorePress: false, ignoreStart: false, active: true, sends: 0, hide: false,
  };
  const results = exampleResults();
  results.inspect.nodes[0]!.testID = save.testID;
  delete results.inspect.nodes[0]!.value;
  socket.on('message', data => {
    const { id, command: q } = requestV4.parse(JSON.parse(data.toString()));
    const reply = (result: object) => socket.send(JSON.stringify({ id, ok: true, result }));
    if (q.op === 'press') {
      state.presses++;
      if ('ticket' in q) {
        state.tickets.push(q.ticket);
        state.onTicket?.();
        if (state.ignorePress) return;
        const node = correlation.nodes[0]!;
        assert(node.kind === 'action');
        node.actionId = q.ticket.actionId;
        const respond = () => reply({ ...results.press, actionId: state.forged ? randomUUID() : node.actionId });
        return state.holdPress ? state.holdPress(respond) : respond();
      }
      return reply(results.press);
    }
    if (q.op !== 'networkInspector') return reply(results[q.op]);
    const scope = { captureId: q.captureId, generation: q.generation, action: q.action };
    if (q.action === 'start') {
      state.sends++;
      return state.ignoreStart ? undefined : reply({ ...scope, cursor: 0 });
    }
    if (q.action === 'stop') return reply({ ...scope, stopped: true });
    if (q.action === 'clear') return reply({ ...scope, cleared: true });
    const row = { ...result.row, seq: 4 };
    if (q.action === 'list') {
      const through = 4;
      const snapshots = q.mode === 'snapshot' ? [row] : [{ ...row, seq: 3 }, row];
      const rows = q.mode === 'head' || state.hide ? [] : snapshots.filter(r =>
        (q.mode === 'snapshot' ? r.startSeq : r.seq) > q.after).slice(0, q.limit);
      const next = rows.at(-1)?.seq ?? through;
      const respond = () => reply({ ...scope, mode: q.mode, rows, next, through, hasMore: next < through,
        active: state.active, lost: state.lost, evicted: 0, dropped: 0 });
      return state.holdList ? state.holdList(respond) : respond();
    }
    state.gets++;
    if (state.rejectNextProof) {
      state.rejectNextProof = false;
      return socket.send(JSON.stringify({ id, ok: false, code: 'BUSY', outcome: 'rejected' }));
    }
    if (state.evict) return socket.send(JSON.stringify({ id, ok: false, code: 'EVICTED', outcome: 'rejected' }));
    const fields = 'include' in q.selection ? q.selection.include : [];
    return reply({ ...scope, row, sections: {
      ...(fields?.includes('correlation') && { correlation }),
      ...(fields?.includes('transport') && { transport: state.pending ? { state: 'pending', dropped: 0 } : transport }),
    } });
  });
  async function flushPeer() {
    socket.ping();
    await once(socket, 'pong');
  }
  await flushPeer();
  return { root, home, target, state, flushPeer };
}

for (const platform of ['ios','android'] as const) {
  test(platform + ' only the active context receives an action ID, including a separate process', async t => {
    const { root, target, state } = await setup(t, platform);
    const contextId = await bind(target);
    const a = await connect({ ...target, contextId });
    const b = await connect({ ...target, contextId: await bind(target) });
    const limited = await connect({ ...target, contextId: await bind({ ...target, networkInspector: false }) });
    t.after(async () => { await Promise.all([a.close(), b.close(), limited.close()]); });
    assert.equal((await a.status()).bridgeVersion, 4);
    assert.equal((await limited.status()).networkInspector, undefined);
    const net = a.networkInspector;
    const { cursor } = await net.start({ ...start, extensions: ['correlation'] });
    assert.equal((await b.press(save)).actionId, undefined);
    assert.equal((await limited.press(save)).actionId, undefined);
    assert.equal((await a.fill(save, 'sample')).actionId, undefined);
    assert.equal(state.tickets.length, 0);
    await assert.rejects(b.networkInspector.list(), { code: 'SESSION_BUSY' });
    const run = await child(root, ['--input-type=module', '-e', `
      import { connect } from '${new URL('../src/app/index.js', import.meta.url).href}';
      const app = await connect({ contextId: '${contextId}' });
      try { console.log(JSON.stringify(await app.press({ testID: 'save' }))); }
      finally { await app.close(); }
    `]);
    assert.equal(run.exit, 0);
    const ticket = state.tickets[0]!;
    const actionId = ticket.actionId;
    assert.equal(JSON.parse(run.out).actionId, actionId);
    for (const value of [ticket.nonce, ticket.captureId, contextId]) assert(!run.out.includes(value));
    const row = await net.wait({ since: cursor, actionId });
    assert.equal(state.gets, 2);
    assert.equal(row.status, 422);
    assert(!JSON.stringify(row).includes(actionId));
    const page = await net.list({ actionId });
    assert.equal(page.rows.length, 1);
    assert(!JSON.stringify(page).includes(actionId));
    assert.equal((await net.list({ actionId: randomUUID() })).rows.length, 0);
    assert.equal((await net.waterfall({ actionId })).rows[0]?.ref, row.ref);
    await assert.rejects(net.get(row.ref, { include: ['transport'] }), { code: 'SECURE' });
    state.active = false;
    const changes = [];
    for await (const change of net.watch({ since: cursor, actionId })) changes.push(change);
    assert.equal(changes.length, 1);
    state.hide = true;
    state.lost = 1;
    await assert.rejects(net.wait({ since: cursor, actionId }), { code: 'EVENTS_LOST' });
    state.lost = 0;
    state.hide = false;
    state.evict = true;
    await assert.rejects(net.list({ actionId }), { code: 'EVENTS_LOST' });
    state.evict = false;
    await net.stop();
    assert.equal((await a.press(save)).actionId, undefined);
    await net.clear({ details: true });
    await net.start({ ...start, extensions: ['correlation'] });
    await assert.rejects(net.get(row.ref), { code: 'STALE_REF' });
    await assert.rejects(net.list({ actionId }), { code: 'BAD_RESPONSE' });
    await net.clear({ details: true });
  });
}

test('transport polling yields to actions, honors abort and returns the last pending snapshot at deadline', async t => {
  const { target, state } = await setup(t);
  const app = await connect(target);

  const net = app.networkInspector;
  await net.start({ ...start, extensions: ['transport'] });
  const ref = (await net.list()).rows[0]!.ref;
  state.pending = true;
  const read = net.get(ref, { include: ['transport'], timeoutMs: 350 });
  for (let i = 0; i < 50 && !state.gets; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(state.gets, 1);
  await new Promise(resolve => setTimeout(resolve, 12));
  assert.equal((await app.press(save)).actionId, undefined);
  assert.equal((await read).sections.transport?.state, 'pending');
  const controller = new AbortController();
  const aborted = net.get(ref, { include: ['transport'], signal: controller.signal, timeoutMs: 1000 });
  setTimeout(() => controller.abort(), 25);
  await assert.rejects(aborted, { code: 'ABORTED' });
  assert.deepEqual((await net.get(ref)).sections, {});
  state.pending = false;
  assert.equal((await net.get(ref, { include: ['transport'] })).sections.transport?.state, 'ready');
  await assert.rejects(net.list({ actionId: randomUUID() }), { code: 'SECURE' });
  await app.close();
});

test('closing a queued sender frees its slot before the read finishes and never dispatches the press', async t => {
  const { target, state } = await setup(t);
  const bound = { ...target, contextId: await bind(target) };
  const reader = await connect(bound);
  const sender = await connect(bound);
  const next = await connect(bound);
  t.after(async () => { await Promise.all([reader.close(), sender.close(), next.close()]); });
  const { ref } = (await sender.inspect()).nodes.find(n => n.testID === save.testID)!;
  const net = reader.networkInspector;
  await net.start({ ...start, extensions: ['correlation'] });
  const blocked = Promise.withResolvers<() => void>();
  state.holdList = blocked.resolve;
  const read = net.list();
  const release = await blocked.promise;
  try {
    const closed = assert.rejects(sender.press(ref, { timeoutMs: 2500 }), { code: 'CLOSED', outcome: 'unknown' });
    await new Promise(resolve => setTimeout(resolve, 150));
    await sender.close();
    await closed;
    // A second client can wait behind the same read until its own deadline.
    await new Promise(resolve => setTimeout(resolve, 60));
    await assert.rejects(next.press(ref, { timeoutMs: 150 }), { code: 'TIMEOUT' });
  } finally {
    release();
    await read;
  }
  await net.clear({ details: true });
  assert.equal(state.presses, 0);
  assert.equal(state.tickets.length, 0);
});

test('closing after WS dispatch preserves the outstanding write until the peer acknowledges it', async t => {
  const { target, state, flushPeer } = await setup(t);
  const bound = { ...target, contextId: await bind(target) };
  const reader = await connect(bound);
  const sender = await connect(bound);
  t.after(async () => { await Promise.all([reader.close(), sender.close()]); });
  const net = reader.networkInspector;
  await net.start({ ...start, extensions: ['correlation'] });
  const dispatched = Promise.withResolvers<() => void>();
  state.holdPress = dispatched.resolve;
  const closed = assert.rejects(sender.press(save), { code: 'CLOSED', outcome: 'unknown' });
  const acknowledge = await dispatched.promise;
  await sender.close();
  await closed;
  await assert.rejects(net.list(), { code: 'BUSY' });
  acknowledge();
  // The peer processes this ping after its response frame on the same socket.
  await flushPeer();
  await net.clear({ details: true });
  assert.equal(state.presses, 1);
  assert.equal(state.tickets.length, 1);
});

test('an unacknowledged start never arms a press and unknown or forged press outcomes never replay', async t => {
  const { target, state } = await setup(t);
  const app = await connect(target);

  const net = app.networkInspector;
  state.ignoreStart = true;
  await assert.rejects(net.start({ ...start, extensions: ['correlation'], timeoutMs: 150 }), { outcome: 'unknown' });
  assert.equal((await app.press(save)).actionId, undefined);
  await net.clear({ details: true });
  state.ignoreStart = false;
  await net.start({ ...start, extensions: ['correlation'] });
  state.forged = true;
  await assert.rejects(app.press(save), { code: 'BAD_RESPONSE', outcome: 'unknown' });
  state.ignorePress = true;
  await assert.rejects(app.press(save, { timeoutMs: 150 }), { outcome: 'unknown' });
  assert.equal(state.presses, 3);
  assert.equal(state.sends, 2);
  assert.equal(state.tickets.length, 2);
  assert.notEqual(state.tickets[0]!.nonce, state.tickets[1]!.nonce);
  await app.close();
});

test('staged v4 records are invisible and conflicting records never shadow a legacy installation', async t => {
  const { root, home } = environment(t);
  const old = await install(t, root);
  const next = traceFixture('ios', ['transport'], project(t)).config;
  const stage = join(home, 'embedded', 'setup', next.installation.installationId);
  const dir = installationDirectory(home, next.installation);
  const record = join(dir, next.installation.installationId);
  mkdirSync(dir, { mode: 0o700 });
  mkdirSync(stage, { mode: 0o700, recursive: true });
  const write = (path: string, item: object) =>
    writeFileSync(join(path, 'installation.json'), JSON.stringify(item), { mode: 0o600 });
  write(stage, next.installation);
  writeFileSync(join(stage, 'connection.json'), JSON.stringify(next.connection), { mode: 0o600 });
  assert.equal(installations(home).length, 1);
  renameSync(stage, record);
  assert.equal(installations(home).length, 2);
  assert(readConnection(next.installation.installationId).port === next.connection.port);
  write(record, { ...next.installation, projectRoot: root });
  assert.throws(() => installations(home), { code: 'INVALID_STATE' });
  write(record, { ...next.installation, installationId: old.item.installationId });
  const conflict = join(dir, old.item.installationId);
  renameSync(record, conflict);
  assert.throws(() => readConnection(old.item.installationId), { code: 'INVALID_STATE' });
  renameSync(conflict, stage);
  assert.equal(readConnection(old.item.installationId).port, old.port);
  rmSync(stage, { recursive: true });
  assert.deepEqual(installations(home), [old.item]);
});

test('the listener rechecks a revoked binding after dispatch and before the next action', async t => {
  const { root, home, target, state } = await setup(t);
  const contextId = await bind(target);
  const app = await connect({ ...target, contextId });
  await app.networkInspector.start({ ...start, extensions: ['correlation'] });
  state.onTicket = () => unlinkSync(join(home, 'contexts', key(root), contextId + '.json'));
  await assert.rejects(app.press(save), { code: 'SECURE', outcome: 'unknown' });
  await assert.rejects(app.press(save), { code: 'SECURE', outcome: 'rejected' });
  assert.equal(state.presses, 1);
  assert.equal(state.tickets.length, 1);
  await app.close();
});

test('expiry and a new unextended capture both disarm the same temporary owner', async t => {
  const { target, state } = await setup(t);
  const app = await connect(target);
  const net = app.networkInspector;
  await net.start({ ...start, extensions: ['correlation'], durationMs: 25 });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await app.press(save)).actionId, undefined);
  await net.clear({ details: true });
  await net.start(start);
  assert.equal((await app.press(save)).actionId, undefined);
  assert.equal(state.tickets.length, 0);
  await app.close();
});

test('a rejected correlation read resumes the same wait without repeating the press', async t => {
  const { target, state } = await setup(t);
  const app = await connect({ ...target, contextId: await bind(target) });
  t.after(() => app.close());
  const net = app.networkInspector;
  const { cursor } = await net.start({ ...start, extensions: ['correlation'] });
  const { actionId } = await app.press(save);
  assert(actionId);
  state.rejectNextProof = true;
  const row = await net.wait({ since: cursor, actionId });
  assert.equal(row.status, 422);
  assert.equal(state.gets, 3);
  assert.equal(state.presses, 1);
  assert.equal(state.tickets.length, 1);
  await net.clear({ details: true });
});
