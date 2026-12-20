import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { HostRun } from '../src/host-run.js';
import { helloSchema, type Request } from '../src/protocol.js';
import { project } from './fixture.js';

const frames = readFileSync(new URL('../../examples/screen-android.jsonl', import.meta.url), 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line));
const hello = helloSchema.parse(frames[0]);

async function setup(t: TestContext, legacy = false, now?: () => number) {
  const sent: Request[] = [];
  const behavior: { intercept?: (r: Request) => boolean } = {};
  function answer(r: Request, fields: object = {}) {
    const { version, op, requestId, hostRunId, sessionId, generation } = r;
    run.receive({ version, op, requestId, hostRunId, sessionId, generation, ok: true, ...fields });
  }
  const run = new HostRun(
    legacy ? { ...hello, capabilities: hello.capabilities.slice(0, 8) } : hello,
    ({ request }) => {
      sent.push(request);
      if (behavior.intercept?.(request)) return;
      if (request.op === 'screenshot') {
        const { image, png } = frames[request.ref ? 12 : 10];
        answer(request, { image, png });
      } else if (request.op === 'inspect') answer(request, { tree: frames[6].tree });
      else if (request.op === 'reset') answer(request, { nextGeneration: request.generation + 1 });
      else if (request.op === 'cancelCapture') answer(request, { captureId: request.captureId });
      else answer(request);
    }, undefined, now
  );
  t.after(() => run.close());
  const root = project(t);
  for (const name of ['A', 'B', 'C']) assert.ok((await run.execute({ op: 'create', name, project: root })).ok);
  sent.length = 0;
  return { run, sent, answer, behavior };
}

test('show preserves the v1 conflict, switch and temporary capture respect pin and restore B', async (t) => {
  const { run, sent } = await setup(t);
  assert.ok((await run.execute({ op: 'show', target: 'B', pin: true })).ok);
  for (const cmd of [
    { op: 'show', target: 'A', switch: true },
    { op: 'screenshot', target: 'A' },
    { op: 'hide', target: 'B' },
    { op: 'destroy', target: 'B' },
    { op: 'reset', target: 'B' },
    { op: 'unpin', target: 'C' },
  ] as const)
    assert.equal((await run.execute(cmd)).ok, false);
  assert.equal(sent.length, 1);
  assert.ok((await run.execute({ op: 'unpin', target: 'B' })).ok);
  assert.equal((await run.execute({ op: 'show', target: 'A' })).ok, false);
  const result = await run.execute({ op: 'screenshot', target: 'A', testID: 'title' });
  assert.ok(result.ok && result.op === 'screenshot' && result.image.elementId === 'e1');
  assert.deepEqual(
    sent.map((r) => r.op),
    ['show', 'hide', 'show', 'inspect', 'screenshot', 'hide', 'show']
  );
  assert.ok(sent[1]?.op === 'hide' && sent[1].temporary);
  assert.equal(run.list().find((s) => s.shown)?.name, 'B');
  assert.ok((await run.execute({ op: 'show', target: 'A', switch: true })).ok);
  assert.equal(run.list().find((s) => s.shown)?.name, 'A');
});

test('unsupported host never switches, even on a missing testID', async (t) => {
  const { run, sent } = await setup(t, true);
  const result = await run.execute({ op: 'screenshot', target: 'A', testID: 'missing' });
  assert.ok(!result.ok && result.error.code === 'UNSUPPORTED');
  assert.equal(sent.length, 0);
});

test('a ref is never rebound, mismatched metadata and protected trees fail closed', async (t) => {
  const { run, behavior, sent, answer } = await setup(t);
  const inspected = await run.execute({ op: 'inspect', target: 'A' });
  assert.ok(inspected.ok && inspected.op === 'inspect');
  const { hostRunId, sessionId, generation } = inspected;
  const ref = { hostRunId, sessionId, generation, revision: 1, elementId: 'e1' };
  sent.length = 0;
  assert.ok((await run.execute({ op: 'screenshot', target: 'A', ref })).ok);
  assert.deepEqual(
    sent.map((r) => r.op),
    ['show', 'screenshot', 'hide']
  );
  const stale = await run.execute({ op: 'screenshot', target: 'A', ref: { ...ref, revision: 2 } });
  assert.ok(!stale.ok && stale.error.code === 'STALE_REF');
  assert.equal(sent.length, 3);
  behavior.intercept = (r) => {
    if (r.op !== 'screenshot') return false;
    answer(r, { image: frames[10].image, png: frames[10].png });
    return true;
  };
  assert.equal((await run.execute({ op: 'screenshot', target: 'A', ref })).ok, false);
  for (const [nodes, code] of [
    [[], 'NOT_FOUND'],
    [[...frames[6].tree.nodes, { ...frames[6].tree.nodes[0], elementId: 'e2' }], 'AMBIGUOUS'],
    [
      [...frames[6].tree.nodes, { elementId: 'pass', role: 'input', visibility: 'hidden', secure: true }],
      'UNSUPPORTED',
    ],
  ] as const) {
    behavior.intercept = (r) => {
      if (r.op !== 'inspect') return false;
      answer(r, { tree: { ...frames[6].tree, nodes } });
      return true;
    };
    const result = await run.execute({ op: 'screenshot', target: 'A', testID: 'title' });
    assert.ok(!result.ok && result.error.code === code);
    assert.equal(run.window.status().owner, null);
  }
});

test('FIFO guards both owners and rejects a queued generation after reset', async (t) => {
  const { run, behavior, answer } = await setup(t);
  await run.execute({ op: 'show', target: 'B' });
  const started = Promise.withResolvers<Request>();
  behavior.intercept = (r) => {
    if (r.op !== 'screenshot') return false;
    started.resolve(r);
    return true;
  };
  const first = run.execute({ op: 'screenshot', target: 'A' });
  const req = await started.promise;
  const second = run.execute({ op: 'screenshot', target: 'C' });
  const third = run.execute({ op: 'show', target: 'A', switch: true });
  assert.equal(run.window.status().queued, 2);
  for (const target of ['A', 'B']) {
    const result = await run.execute({ op: 'reset', target });
    assert.ok(!result.ok && result.error.code === 'SESSION_BUSY');
  }
  assert.ok((await run.execute({ op: 'reset', target: 'C' })).ok);
  answer(req, { image: frames[10].image, png: frames[10].png });
  assert.ok((await first).ok);
  const stale = await second;
  assert.ok(!stale.ok && stale.error.code === 'STALE_SESSION');
  assert.ok((await third).ok);
  assert.equal(run.list().find((s) => s.shown)?.name, 'A');
});

test('deadline sends cancelCapture and waits for an exact confirmation before restoring', async (t) => {
  const { run, sent, behavior, answer } = await setup(t);
  await run.execute({ op: 'show', target: 'B' });
  const cancel = Promise.withResolvers<Request>();
  behavior.intercept = (r) => {
    if (r.op === 'cancelCapture') cancel.resolve(r);
    return r.op === 'screenshot' || r.op === 'cancelCapture';
  };
  const pending = run.execute({ op: 'screenshot', target: 'A', timeoutMs: 60 });
  const request = await cancel.promise;
  assert.ok(request.op === 'cancelCapture');
  const shot = sent.find((r) => r.op === 'screenshot')!;
  assert.equal(request.captureId, shot.requestId);
  answer(request, { captureId: 'other' });
  assert.equal(sent.at(-1)?.op, 'cancelCapture');
  const next = run.execute({ op: 'show', target: 'C', switch: true });
  answer(request, { captureId: shot.requestId });
  const reply = await pending;
  assert.ok(!reply.ok && reply.error.code === 'TIMEOUT');
  assert.ok((await next).ok);
  answer(shot, { image: frames[10].image, png: frames[10].png });
  assert.deepEqual(
    sent.slice(-4).map((r) => r.op),
    ['hide', 'show', 'hide', 'show']
  );
  assert.equal(run.list().find((s) => s.shown)?.name, 'C');
});

test('queued abort removes a waiter, active abort waits for terminal frame before releasing', async (t) => {
  const { run, sent, behavior, answer } = await setup(t);
  const started = Promise.withResolvers<Request>();
  behavior.intercept = (r) => {
    if (r.op === 'frame') started.resolve(r);
    return r.op === 'frame' || r.op === 'cancelCapture';
  };
  const a = new AbortController();
  const b = new AbortController();
  const active = run.execute({ op: 'withDevice', target: 'A' }, { signal: a.signal, hold: async () => true });
  const request = await started.promise;
  const waiting = run.execute({ op: 'show', target: 'B' }, { signal: b.signal });
  b.abort();
  const removed = await waiting;
  assert.ok(!removed.ok && removed.error.code === 'CANCELLED');
  a.abort();
  assert.equal(sent.at(-1)?.op, 'cancelCapture');
  answer(request);
  const result = await active;
  assert.ok(!result.ok && result.error.code === 'CANCELLED');
  assert.equal(sent.at(-1)?.op, 'hide');
  assert.equal(run.window.status().owner, null);
});

test('failed switch rolls back, failed restoration blocks further operations', async (t) => {
  const { run, behavior, answer } = await setup(t);
  await run.execute({ op: 'show', target: 'B' });
  let rejectId = run.list()[0]!.sessionId;
  behavior.intercept = (r) => {
    if (r.op !== 'show' || r.sessionId !== rejectId) return false;
    answer(r, { ok: false, error: { code: 'HOST_ERROR', reason: 'Cannot present', outcome: 'rejected' } });
    return true;
  };
  assert.equal((await run.execute({ op: 'show', target: 'A', switch: true })).ok, false);
  assert.equal(run.list().find((s) => s.shown)?.name, 'B');
  rejectId = run.list()[1]!.sessionId;
  const result = await run.execute({ op: 'screenshot', target: 'A' });
  assert.ok(!result.ok && result.error.outcome === 'unknown');
  assert.ok(run.window.status().uncertain);
  assert.equal((await run.execute({ op: 'show', target: 'C' })).ok, false);
});

test('a newer inspection cannot authorize stale pixels and no captured data escapes on failure', async t => {
  const { run, behavior, answer } = await setup(t);
  const start = Promise.withResolvers<Request>();
  behavior.intercept = r => {
    if (r.op !== 'screenshot') return false;
    start.resolve(r);
    return true;
  };
  const shot = run.execute({ op: 'screenshot', target: 'A', testID: 'title' });
  const request = await start.promise;
  behavior.intercept = r => {
    if (r.op !== 'inspect') return false;
    answer(r, { tree: { ...frames[6].tree, revision: 2 } });
    return true;
  };
  await run.execute({ op: 'inspect', target: 'A' });
  answer(request, { image: frames[12].image, png: frames[12].png });
  const reply = await shot;
  assert.ok(!reply.ok && reply.error.code === 'STALE_REF');
  assert.equal(run.window.status().owner, null);
  assert.ok(!JSON.stringify(reply).includes(frames[12].png));
});

test('failed temporary hide never shows another session or exposes a connection URL', async t => {
  const { run, sent, behavior, answer } = await setup(t);
  await run.execute({ op: 'show', target: 'B' });
  const token = 'a'.repeat(64);
  behavior.intercept = r => {
    if (r.op !== 'hide') return false;
    answer(r, { ok: false, error: { code: 'WINDOW_BUSY', outcome: 'rejected',
      reason: 'IME open rnbox://connect?token=' + token } });
    return true;
  };
  const reply = await run.execute({ op: 'screenshot', target: 'A' });
  assert.ok(!reply.ok && reply.error.code === 'WINDOW_BUSY');
  assert.ok(!JSON.stringify(reply).includes(token));
  assert.deepEqual(sent.map(r => r.op), ['show', 'hide']);
  assert.equal(run.list().find(s => s.shown)?.name, 'B');
});

test('lack of either confirmation leaves the queue closed, never restores over active capture', async t => {
  const { run, sent, behavior } = await setup(t);
  const started = Promise.withResolvers<void>();
  behavior.intercept = r => {
    if (r.op === 'screenshot') started.resolve();
    return r.op === 'screenshot' || r.op === 'cancelCapture';
  };
  const controller = new AbortController();
  const command = run.execute({ op: 'screenshot', target: 'A' }, { signal: controller.signal });
  await started.promise;
  controller.abort();
  const other = run.execute({ op: 'show', target: 'B', switch: true });
  const result = await command;
  assert.ok(!result.ok && result.error.outcome === 'unknown');
  const denied = await other;
  assert.ok(!denied.ok && denied.error.code === 'WINDOW_BUSY');
  assert.equal(sent.at(-1)?.op, 'cancelCapture');
  assert.ok(run.window.status().uncertain);
});

test('deadline at lease handoff restores the owner without issuing a zero-duration lease', async t => {
  let clock = 0, issued = false;
  const { run, sent } = await setup(t, false, () => clock);
  await run.execute({ op: 'show', target: 'B' });
  const before = run.window.status();
  const result = await run.execute({ op: 'withDevice', target: 'A', timeoutMs: 500 }, {
    get hold() {
      if (sent.at(-1)?.op === 'frame') clock = 500;
      return async () => { issued = true; return false; };
    },
  });
  assert.equal(issued, false);
  assert.ok(!result.ok && result.error.code === 'TIMEOUT' && result.error.outcome === 'rejected');
  assert.deepEqual(run.window.status(), before);
});

test('a window loan cannot interrupt an action during its selector lookup', async t => {
  const { run, behavior, answer } = await setup(t);
  await run.execute({ op: 'show', target: 'B' });
  const lookup = Promise.withResolvers<Request>();
  behavior.intercept = request => {
    if (request.op === 'press') {
      answer(request, { action: { method: 'native', nativeConfirmed: 'yes',
        handlerDelivered: 'unknown', changeObserved: 'unknown' } });
      return true;
    }
    if (request.op !== 'inspect') return false;
    lookup.resolve(request);
    return true;
  };
  const action = run.execute({ op: 'press', target: 'B', testID: 'title' });
  const pending = await lookup.promise;
  const loan = await run.execute({ op: 'show', target: 'A', switch: true });
  assert.ok(!loan.ok && loan.error.code === 'SESSION_BUSY');
  answer(pending, { tree: frames[6].tree });
  assert.ok((await action).ok);
  assert.ok((await run.execute({ op: 'show', target: 'A', switch: true })).ok);
});
