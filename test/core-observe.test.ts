import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { commandSchema } from '../src/commands.js';
import { HostRun } from '../src/host-run.js';
import { MetroPool } from '../src/metro.js';
import { helloSchema, type Request } from '../src/protocol.js';
import { project } from './fixture.js';

const lines = readFileSync(new URL('../../examples/devtools-android.jsonl', import.meta.url), 'utf8')
  .trim().split('\n').map(line => JSON.parse(line));
const hello = helloSchema.parse(lines[0]);
const sample = (op: string) => lines.find(l => l.ok && l.op === op)[op];
const action = { method: 'native', handlerDelivered: 'unknown', changeObserved: 'no', nativeConfirmed: 'unknown' };
const field = { role: 'TextInput', elementId: 'field', testID: 'title', visibility: 'hidden',
  sessionVisibility: 'visible', value: 'Hello', fabricTag: 18 };

async function setup(t: TestContext, respond: (req: Request) => object | undefined, now = () => performance.now()) {
  const sent: Request[] = [];
  function finish(req: Request, data: object) {
    const { version, hostRunId, sessionId, generation, requestId, op } = req;
    run.receive({ version, hostRunId, sessionId, generation, requestId, op, ok: true, ...data });
  }
  const run = new HostRun(hello, ({ request }) => {
    sent.push(request);
    const result = request.op === 'create' ? {} :
      request.op === 'reset' ? { nextGeneration: request.generation + 1 } : respond(request);
    if (result) finish(request, result);
  }, new MetroPool(), now);
  t.after(() => run.close());
  const root = project(t);
  for (const name of ['A', 'B']) assert.ok((await run.execute({ op: 'create', name, project: root })).ok);
  return { run, sent, finish };
}

function recording(req: Extract<Request, { op: 'trace' }>, pendingRequests = 0) {
  return { trace: { ...sample('trace'), recordingId: req.recordingId, pendingRequests } };
}

test('react follows a full ref, refuses secure data and rejects a stale in-flight reply', async t => {
  let revision = 0;
  const pending = Promise.withResolvers<Request>();
  const { run, finish, sent } = await setup(t, req => {
    if (req.op === 'inspect') return { tree: { source: 'native', revision: ++revision,
      nodes: [field, { ...field, elementId: 'pass', testID: 'pass', secure: true, value: undefined }] } };
    if (req.op === 'react') pending.resolve(req);
  });
  const reply = run.execute({ op: 'react', target: 'A', testID: 'title', component: 'Edit' });
  const request = await pending.promise;
  assert.ok(request.op === 'react' && request.component === 'Edit' && request.ref);
  assert.equal(request.ref.elementId, 'field');
  assert.equal(request.ref.sessionId, run.list()[0]!.sessionId);
  await run.execute({ op: 'inspect', target: 'A', react: true });
  assert.equal(sent.at(-1)?.op, 'inspect');
  finish(request, { react: sample('react') });
  const late = await reply;
  assert.ok(!late.ok && late.error.code === 'STALE_REF');
  const blocked = await run.execute({ op: 'react', target: 'A', testID: 'pass' });
  assert.ok(!blocked.ok && blocked.error.code === 'UNSUPPORTED');
  assert.equal(sent.filter(req => req.op === 'react').length, 1);
});

test('wait combines route, local visibility and value, with explicit absence and change', async t => {
  let revision = 0;
  const { run, sent } = await setup(t, req => {
    assert.equal(req.op, 'inspect');
    return { tree: { source: 'native', revision: ++revision, windowVisible: 'no',
      ...(req.react && { route: { name: 'Form', source: 'react' } }), nodes: [field] } };
  });
  const wait = { op: 'wait', target: 'A', testID: 'title' } as const;
  assert.ok((await run.execute({ ...wait, route: 'Form', visibility: 'visible', value: 'Hello' })).ok);
  assert.ok((await run.execute({ ...wait, changedFrom: '' })).ok);
  assert.ok((await run.execute({ ...wait, testID: 'removed', absent: true })).ok);
  assert.equal(sent.filter(req => req.op === 'inspect' && req.react).length, 1);
  for (const bad of [{ absent: true, value: 'Hello' }, { changedFrom: '', text: 'new' },
    { testID: undefined, value: 'x' }, { testID: undefined, visibility: 'hidden' }]) {
    assert.equal(commandSchema.safeParse({ ...wait, ...bad }).success, false);
  }
});

test('trace serializes only its own session, verifies recording IDs and distinguishes delivery from observation', async t => {
  const delayed = Promise.withResolvers<Request>();
  const { run, sent, finish } = await setup(t, req => {
    if (req.op === 'trace') {
      if (req.mode === 'start') { delayed.resolve(req); return; }
      return recording(req);
    }
    if (req.op === 'inspect') return { tree: { source: 'native', revision: 1, nodes: [field] } };
    return { action };
  });
  const pending = run.execute({ op: 'trace', target: 'A', action: { op: 'press', testID: 'title' },
    until: { testID: 'title', value: 'Hello' } });
  const start = await delayed.promise;
  assert.ok(start.op === 'trace');
  finish(start, { trace: sample('trace') }); // unrelated recording
  assert.ok((await run.execute({ op: 'back', target: 'B' })).ok);
  for (const command of [{ op: 'profile', mode: 'stop' }, { op: 'back' }] as const) {
    const busy = await run.execute({ ...command, target: 'A' });
    assert.ok(!busy.ok && busy.error.code === 'SESSION_BUSY');
  }
  assert.ok(!sent.some(req => req.op === 'press'));
  finish(start, recording(start));
  const result = await pending;
  assert.ok(result.ok && result.op === 'trace');
  assert.equal(result.conditionObserved, 'yes');
  assert.deepEqual(result.action, action);
  assert.equal(result.actionId, sent.find(req => req.op === 'press')!.requestId);
  assert.equal(result.trace.recordingId, start.recordingId);
  assert.ok((await run.execute({ op: 'back', target: 'A' })).ok);
});

test('one deadline preserves evidence and pending request counts without leaking fill or retrying', async t => {
  let now = 0;
  let revision = 0;
  const { run, sent } = await setup(t, req => {
    now += 10;
    if (req.op === 'trace') return recording(req, req.mode === 'read' ? 2 : 0);
    if (req.op === 'inspect') return { tree: { source: 'native', revision: ++revision, nodes: [field] } };
    return { action };
  }, () => now);
  const result = await run.execute({ op: 'trace', target: 'A', timeoutMs: 60,
    action: { op: 'fill', testID: 'title', text: 'PRIVATE' }, until: { testID: 'title', changedFrom: 'Hello' } });
  assert.ok(!result.ok && result.error.code === 'TIMEOUT');
  assert.equal(result.error.outcome, 'unknown');
  assert.equal(result.error.diagnostics?.pendingRequests, 2);
  assert.equal(result.error.diagnostics?.stage, 'wait');
  assert.equal(result.error.diagnostics?.matches, 1);
  assert.deepEqual(result.action, action);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|Hello/);
  assert.equal(sent.filter(req => req.op === 'fill').length, 1);
  assert.deepEqual(sent.slice(2).map(r => r.timeoutMs), [60, 50, 40, 30, 20, 10]);
});

test('ambiguous trace lookup stops recording before returning and never sends the action', async t => {
  const { run, sent } = await setup(t, req => {
    if (req.op === 'trace') return recording(req);
    return { tree: { source: 'native', revision: 1, nodes: [field, { ...field, elementId: 'other' }] } };
  });
  const result = await run.execute({ op: 'trace', target: 'A', action: { op: 'press', testID: 'title' } });
  assert.ok(!result.ok && result.error.code === 'AMBIGUOUS' && result.error.outcome === 'rejected');
  assert.equal(result.error.diagnostics?.matches, 2);
  assert.deepEqual(sent.slice(2).map(r => r.op === 'trace' ? r.mode : r.op), ['start', 'inspect', 'stop']);
});

test('reset retires a trace and its late reply cannot target the next generation', async t => {
  const delayed = Promise.withResolvers<Request>();
  const { run, finish, sent } = await setup(t, req => {
    if (req.op === 'trace') return recording(req);
    delayed.resolve(req);
  });
  const trace = run.execute({ op: 'trace', target: 'A', action: { op: 'back' } });
  const old = await delayed.promise;
  assert.ok((await run.execute({ op: 'reset', target: 'A' })).ok);
  const result = await trace;
  assert.ok(!result.ok && result.error.code === 'STALE_SESSION');
  assert.equal(result.error.outcome, 'unknown');
  assert.equal(result.trace, undefined);
  finish(old, { action });
  assert.equal(sent.at(-1)?.op, 'reset');
});

test('an unobserved handler stays unknown and a trace without a condition never claims a transition', async t => {
  const { run, sent } = await setup(t, req => {
    if (req.op === 'trace') return recording(req);
    if (req.op === 'network' || req.op === 'profile') return { [req.op]: sample(req.op) };
    return { action };
  });
  const result = await run.execute({ op: 'trace', target: 'A', action: { op: 'back' } });
  assert.ok(result.ok && result.op === 'trace');
  assert.equal(result.conditionObserved, 'unknown');
  assert.equal(result.action.handlerDelivered, 'unknown');
  assert.equal(result.action.changeObserved, 'no');
  assert.ok(!sent.some(req => req.op === 'inspect'));
  for (const op of ['network', 'profile'] as const) {
    const read = await run.execute({ op, target: 'A', mode: 'read' });
    assert.ok(read.ok && read.op === op);
    const last = sent.at(-1)!;
    assert.ok('mode' in last && last.mode === 'read');
  }
});

test('trace read timeout retains the last inspected revision and match count', async t => {
  let now = 0;
  let revision = 0;
  const { run } = await setup(t, req => {
    now += 10;
    if (req.op === 'trace') return recording(req, req.mode === 'read' ? 2 : 0);
    if (req.op === 'inspect') return { tree: { source: 'native', revision: ++revision, nodes: [field] } };
    return { action };
  }, () => now);
  const result = await run.execute({ op: 'trace', target: 'A', timeoutMs: 50,
    action: { op: 'fill', testID: 'title', text: 'PRIVATE' }, until: { testID: 'title', changedFrom: 'Hello' } });
  assert.ok(!result.ok && result.error.code === 'TIMEOUT');
  assert.equal(result.error.outcome, 'unknown');
  assert.equal(result.error.diagnostics?.matches, 1);
  assert.equal(result.error.diagnostics?.revision, 2);
});
