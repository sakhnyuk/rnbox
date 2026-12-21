import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HostRun } from '../src/host-run.js';
import type { Hello, HostCommand, Request } from '../src/protocol.js';
import { project } from './fixture.js';

export const hello: Hello = {
  version: 1, hostRunId: 'host',
  capabilities: ['create', 'inspect', 'show', 'hide', 'reset', 'destroy'], sharedResources: ['network'],
};

function ack({ timeoutMs, ...request }: Request) {
  if (request.op === 'create') {
    const { name, project, ...base } = request;
    return { ...base, ok: true };
  }
  if (request.op === 'reset') return { ...request, ok: true, nextGeneration: request.generation + 1 };
  return { ...request, ok: true };
}

test('dispatch uses remaining budget, resets retire pending calls, late replies do not win', async t => {
  const root = project(t);
  let now = 0;
  const frames: HostCommand[] = [];
  const run = new HostRun(hello, frame => {
    frames.push(frame);
    if (frame.request.op !== 'inspect') run.receive(ack(frame.request));
  }, undefined, () => now);
  t.after(() => run.close());
  const first = run.execute({ op: 'create', name: 'one', project: root, timeoutMs: 1000 });
  now = 200;
  await assert.rejects(run.execute({ op: 'create', name: 'one', project: root }), /already in use/);
  assert.ok((await first).ok);
  assert.equal(frames[0]?.request.timeoutMs, 800);
  const inspect = run.execute({ op: 'inspect', target: 'one' });
  const old = frames[1]!.request;
  assert.ok((await run.execute({ op: 'reset', target: 'one' })).ok);
  assert.deepEqual(frames[2]?.runtime, frames[0]?.runtime);
  const stale = await inspect;
  assert.ok(!stale.ok && stale.error.code === 'STALE_SESSION');
  run.receive({ ...ack(old), tree: { revision: 3, nodes: [], source: 'native' } });
  assert.equal(run.list()[0]?.revision, 0);
  const lost = run.execute({ op: 'inspect', target: 'one', timeoutMs: 50 });
  now += 51;
  run.expire();
  const expired = await lost;
  assert.ok(!expired.ok && expired.error.code === 'TIMEOUT' && expired.error.outcome === 'unknown');
  const pending = run.execute({ op: 'inspect', target: 'one' });
  await run.execute({ op: 'destroy', target: 'one' });
  const destroyed = await pending;
  assert.ok(!destroyed.ok && destroyed.error.code === 'STALE_SESSION');
  assert.deepEqual(run.list(), []);
});

test('a timeout while starting Metro releases the process and the name', async t => {
  const run = new HostRun(hello, ({ request }) => { run.receive(ack(request)); });
  t.after(() => run.close());
  const reply = await run.execute({ op: 'create', name: 'a', project: project(t, 'wait'), timeoutMs: 100 });
  assert.ok(!reply.ok && reply.error.code === 'TIMEOUT' && reply.error.outcome === 'rejected');
  assert.ok((await run.execute({ op: 'create', name: 'a', project: project(t) })).ok);
});

test('a closed transport that refused the frame leaves the name reusable', async t => {
  let connected = false;
  const run = new HostRun(hello, ({ request }) => {
    if (!connected) return false;
    run.receive(ack(request));
  });
  t.after(() => run.close());
  const command = { op: 'create', name: 'one', project: project(t) } as const;
  const refused = await run.execute(command);
  assert.ok(!refused.ok && refused.error.outcome === 'rejected');
  connected = true;
  assert.ok((await run.execute(command)).ok);
  await run.close();
  assert.deepEqual(run.list(), []);
});

test('iOS hello selects a simulator runtime for create and reset', async t => {
  const frames: HostCommand[] = [];
  const run = new HostRun({ ...hello, platform: 'ios' }, frame => {
    frames.push(frame);
    run.receive(ack(frame.request));
  });
  t.after(() => run.close());
  assert.ok((await run.execute({ op: 'create', project: project(t), name: 'one' })).ok);
  assert.ok((await run.execute({ op: 'reset', target: 'one' })).ok);
  assert.match(frames[0]!.runtime!.bundleUrl, /^http:\/\/127\.0\.0\.1:\d+\/index\.bundle\?platform=ios&dev=true/);
  assert.deepEqual(frames[1]?.runtime, frames[0]?.runtime);
  const unsupported = await run.execute({ op: 'press', target: 'one', testID: 'absent' });
  assert.ok(!unsupported.ok && unsupported.error.code === 'UNSUPPORTED');
  const { hostRunId, sessionId, generation } = frames[0]!.request;
  const target = { hostRunId, sessionId, generation };
  const stale = await run.execute({ op: 'press', target, ref: { ...target, revision: 1, elementId: 'old' } });
  assert.ok(!stale.ok && stale.error.code === 'STALE_SESSION');
  assert.equal(frames.length, 2);
});

test('actions resolve once, preserve the deadline and reject missing, duplicate and stale targets', async t => {
  const frames: Request[] = [];
  let now = 0;
  let count = 0;
  let revision = 0;
  const sent = Promise.withResolvers<void>();
  const run = new HostRun({ ...hello, capabilities: [...hello.capabilities, 'press', 'fill'] }, ({ request }) => {
    frames.push(request);
    const { op, requestId, sessionId, generation, hostRunId, version } = request;
    const base = { op, requestId, sessionId, generation, hostRunId, version, ok: true };
    if (op === 'inspect') {
      now += 40;
      run.receive({ ...base, tree: { source: 'native', revision: ++revision,
        nodes: Array.from({ length: count }, (_, i) => ({
          elementId: 'n' + i, role: 'EditText', visibility: 'hidden', testID: 'title', text: '',
        })) } });
    } else if (op === 'press' || op === 'fill') {
      if (op === 'press') sent.resolve();
      else run.receive({ ...base, action: {
        method: 'native', handlerDelivered: 'unknown', changeObserved: 'yes', nativeConfirmed: 'yes',
      } });
    } else run.receive(ack(request));
  }, undefined, () => now);
  t.after(() => run.close());
  assert.ok((await run.execute({ op: 'create', project: project(t), name: 'A' })).ok);
  const press = { op: 'press', target: 'A', testID: 'title', timeoutMs: 100 } as const;
  const missing = await run.execute(press);
  assert.ok(!missing.ok && missing.error.code === 'NOT_FOUND');
  count = 2;
  for (const command of [press, { ...press, op: 'wait' }] as const) {
    const ambiguous = await run.execute(command);
    assert.ok(!ambiguous.ok && ambiguous.error.code === 'AMBIGUOUS');
  }
  count = 1;
  const late = await run.execute({ ...press, timeoutMs: 40 });
  assert.ok(!late.ok && late.error.code === 'TIMEOUT' && late.error.outcome === 'rejected');
  assert.equal(frames.filter(f => f.op === 'press').length, 0);
  const fill = await run.execute({ ...press, op: 'fill', text: 'a b\n' });
  assert.ok(fill.ok && fill.op === 'fill');
  const action = frames.at(-1)!;
  assert.ok(action.op === 'fill');
  assert.equal(action.timeoutMs, 60);
  assert.equal(action.text, 'a b\n');
  assert.equal(action.ref.revision, revision);
  const empty = await run.execute({ op: 'wait', target: 'A', testID: 'title', text: '' });
  assert.ok(empty.ok && empty.op === 'inspect');
  const stale = await run.execute({ op: 'press', target: 'A', ref: action.ref });
  assert.ok(!stale.ok && stale.error.code === 'STALE_REF');
  const lost = run.execute(press);
  await sent.promise;
  now += 101;
  run.expire();
  const expired = await lost;
  assert.ok(!expired.ok && expired.error.code === 'TIMEOUT' && expired.error.outcome === 'unknown');
  assert.equal(frames.filter(f => f.op === 'press').length, 1);
});

test('wait observes later trees and never moves to the next generation', async t => {
  let reads = 0;
  let now = 0;
  const budgets: number[] = [];
  const run = new HostRun(hello, ({ request }) => {
    if (request.op !== 'inspect') { run.receive(ack(request)); return; }
    budgets.push(request.timeoutMs);
    now += 100;
    run.receive({ ...ack(request), tree: { source: 'native', revision: ++reads,
      nodes: [{ elementId: 'n', role: 'Text', visibility: 'visible', text: reads === 2 ? 'ready' : 'initial' }] } });
  }, undefined, () => now);
  t.after(() => run.close());
  assert.ok((await run.execute({ op: 'create', project: project(t), name: 'A' })).ok);
  const wait = { op: 'wait', target: 'A', text: 'ready', timeoutMs: 250 } as const;
  const ready = await run.execute(wait);
  assert.ok(ready.ok && ready.op === 'inspect' && ready.tree.revision === 2);
  assert.deepEqual(budgets, [250, 150]);
  const later = run.execute(wait);
  assert.ok((await run.execute({ op: 'reset', target: 'A' })).ok);
  const stale = await later;
  assert.ok(!stale.ok && stale.error.code === 'STALE_SESSION');
  assert.equal(reads, 3);
  const expired = await run.execute(wait);
  assert.ok(!expired.ok && expired.error.code === 'TIMEOUT');
  assert.deepEqual(budgets.slice(-3), [250, 150, 50]);
});

test('reset between lookup and dispatch never presses in the replacement runtime', async t => {
  const ops: string[] = [];
  const run = new HostRun({ ...hello, capabilities: [...hello.capabilities, 'press'] }, ({ request }) => {
    ops.push(request.op);
    if (request.op === 'inspect') {
      run.receive({ ...ack(request), tree: { source: 'native', revision: 1, nodes: [
        { elementId: 'n', testID: 'create', role: 'View', visibility: 'hidden' },
      ] } });
    } else run.receive(ack(request));
  });
  t.after(() => run.close());
  assert.ok((await run.execute({ op: 'create', project: project(t), name: 'A' })).ok);
  const pending = run.execute({ op: 'press', target: 'A', testID: 'create' });
  assert.ok((await run.execute({ op: 'reset', target: 'A' })).ok);
  const result = await pending;
  assert.ok(!result.ok && result.error.code === 'STALE_SESSION' && result.generation === 1);
  assert.deepEqual(ops, ['create', 'inspect', 'reset']);
});
