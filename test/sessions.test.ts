import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { requestSchema, responseSchema, type Hello, type Request } from '../src/protocol.js';
import { SessionModel } from '../src/sessions.js';

const hello: Hello = {
  version: 1, hostRunId: 'run',
  capabilities: ['create', 'inspect', 'reset', 'destroy', 'press', 'fill', 'show', 'hide'],
  sharedResources: ['cookies', 'asyncStorage'],
};

function command(op: Request['op'], requestId: string, sessionId = 'x', generation = 1) {
  return { version: 1, hostRunId: 'run', op, requestId, sessionId, generation };
}

function send(model: SessionModel, envelope: ReturnType<typeof command>, args = {}) {
  const input = { ...envelope, timeoutMs: 100, ...args };
  assert.equal(model.enqueue(input), undefined);
  assert.deepEqual(model.dispatch(envelope.requestId), input);
  return { ...envelope, ok: true };
}

function create(model: SessionModel, id = 'x') {
  const generation = model.nextGeneration(id);
  const reply = send(model, command('create', 'create-' + id + generation, id, generation),
    { name: 'alias-' + id, project: '/work/' + id });
  assert.deepEqual(model.receive(reply), reply);
}

function tree(revision: number) {
  return { revision, source: 'native', nodes: [{ elementId: 'save', role: 'button', visibility: 'visible' }] };
}

function inspect(model: SessionModel, id = 'x', revision = 1, generation = 1) {
  const reply = send(model, command('inspect', 'inspect-' + id + generation + '-' + revision, id, generation));
  const result = { ...reply, tree: tree(revision) };
  assert.deepEqual(model.receive(result), result);
  return { hostRunId: 'run', sessionId: id, generation, revision, elementId: 'save' };
}

test('JSONL example is an executable exchange, each reply is consumed once', () => {
  const [greeting, ...lines] = readFileSync(new URL('../../examples/session.jsonl', import.meta.url), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const model = new SessionModel(greeting);
  assert.equal(lines.length % 2, 0);
  for (let i = 0; i < lines.length; i += 2) {
    const input = requestSchema.parse(lines[i]);
    const reply = responseSchema.parse(lines[i + 1]);
    assert.equal(model.enqueue(input), undefined);
    assert.deepEqual(model.dispatch(input.requestId), input);
    assert.deepEqual(model.receive(reply), reply);
    assert.equal(model.receive(reply), undefined);
    if (reply.ok && reply.op === 'press') {
      assert.equal(reply.action.handlerDelivered, 'yes');
      assert.equal(reply.action.changeObserved, 'no');
      assert.equal(reply.action.nativeConfirmed, 'unknown');
    }
  }
  assert.deepEqual(model.list(), []);
});

test('version, required fields, operation shape, tree and confirmation are strict', () => {
  assert.throws(() => new SessionModel({ ...hello, version: 2 }));
  const input = { ...command('inspect', 'i'), timeoutMs: 20 };
  for (const invalid of [{ version: 2 }, { requestId: ' ' }, { generation: 0 }, { sessionId: null },
    { timeoutMs: -1 }, { timeoutMs: 0.5 }, { op: 'fill' }, { op: 'press' }, { extra: true }]) {
    assert.equal(requestSchema.safeParse({ ...input, ...invalid }).success, false);
  }
  const reply = { ...command('inspect', 'i'), ok: true };
  assert.equal(responseSchema.safeParse({ ...reply, tree: { ...tree(1), nodes: [...tree(1).nodes, ...tree(1).nodes] } }).success, false);
  assert.equal(responseSchema.safeParse({ ...reply, ok: false, error: { code: 'HOST_ERROR' } }).success, false);
  assert.equal(responseSchema.safeParse({ ...reply, op: 'press', action: { handlerDelivered: 'yes' } }).success, false);
});

test('0/1/2/3 sessions, remove middle and keep both neighbors addressable', () => {
  const model = new SessionModel(hello);
  assert.deepEqual(model.list(), []);
  const ids = ['alpha', 'middle', 'omega'];
  for (const [index, id] of ids.entries()) {
    create(model, id);
    inspect(model, id, 7);
    assert.deepEqual(model.list().map(s => s.sessionId), ids.slice(0, index + 1));
  }
  const before = model.list();
  const late = send(model, command('inspect', 'late', 'middle'));
  const destroyed = send(model, command('destroy', 'd', 'middle'));
  assert.deepEqual(model.receive(destroyed), destroyed);
  assert.equal(model.receive(destroyed), undefined);
  assert.deepEqual(model.list(), [before[0], before[2]]);
  inspect(model, 'alpha', 8);
  inspect(model, 'omega', 9);
  create(model, 'middle');
  assert.equal(model.receive({ ...late, tree: tree(99) }), undefined);
  assert.equal(model.enqueue({ ...command('destroy', 'old', 'middle'), timeoutMs: 100 })?.error.code, 'STALE_SESSION');
  assert.deepEqual(model.list().map(s => [s.sessionId, s.generation, s.revision]),
    [['alpha', 1, 8], ['omega', 1, 9], ['middle', 2, 0]]);
});

test('reset accepts the old envelope once and rejects delayed commands and replies', () => {
  const model = new SessionModel(hello);
  create(model);
  const ref = inspect(model);
  const late = send(model, command('inspect', 'late'));
  assert.equal(model.enqueue({ ...command('press', 'queued'), ref, timeoutMs: 100 }), undefined);
  const reset = send(model, command('reset', 'reset'));
  assert.equal(model.receive({ ...reset, nextGeneration: 5 }), undefined);
  const result = { ...reset, nextGeneration: 2 };
  assert.deepEqual(model.receive(result), result);
  assert.equal(model.receive(result), undefined);
  assert.equal(model.receive({ ...late, tree: tree(8) }), undefined);
  const rejected = model.dispatch('queued');
  assert.ok(rejected && 'error' in rejected && rejected.error.code === 'STALE_SESSION');
  assert.equal(model.list()[0]?.revision, 0);
  inspect(model, 'x', 1, 2);
  assert.equal(model.enqueue({ ...command('press', 'p', 'x', 2), ref, timeoutMs: 100 })?.error.code, 'STALE_REF');
});

test('wrong host, session, generation or operation cannot consume an outstanding request', () => {
  const model = new SessionModel(hello);
  create(model);
  const response = send(model, command('destroy', 'd'));
  for (const wrong of [{ hostRunId: 'old' }, { sessionId: 'y' }, { generation: 2 }, { op: 'show' }]) {
    assert.equal(model.receive({ ...response, ...wrong }), undefined);
  }
  assert.equal(model.list().length, 1);
  const error = { ...response, ok: false, error: { code: 'HOST_ERROR', outcome: 'rejected', reason: 'busy' } };
  assert.deepEqual(model.receive(error), error);
  assert.equal(model.receive(response), undefined);
  assert.equal(model.list().length, 1);
  const restarted = new SessionModel({ ...hello, hostRunId: 'new' });
  assert.equal(restarted.enqueue({ ...command('inspect', 'i'), timeoutMs: 20 })?.error.code, 'STALE_SESSION');
});

test('a newer inspection invalidates queued refs and older inspect replies', () => {
  const model = new SessionModel(hello);
  create(model);
  const ref = inspect(model);
  const fill = { ...command('fill', 'fill'), ref, timeoutMs: 100, text: '' };
  for (const wrong of [{ hostRunId: 'old' }, { sessionId: 'other' }, { elementId: 'unknown' }]) {
    assert.equal(model.enqueue({ ...fill, ref: { ...ref, ...wrong } })?.error.code, 'STALE_REF');
  }
  assert.equal(model.enqueue(fill), undefined);
  const pending = send(model, command('inspect', 'late'));
  inspect(model, 'x', 3);
  const stale = model.receive({ ...pending, tree: tree(2) });
  assert.ok(stale && !stale.ok && stale.error.code === 'STALE_TREE');
  assert.equal(model.receive({ ...pending, tree: tree(2) }), undefined);
  const rejected = model.dispatch('fill');
  assert.ok(rejected && 'error' in rejected && rejected.error.code === 'STALE_REF');
  assert.equal(model.list()[0]?.revision, 3);
});

test('unsupported actions fail explicitly', () => {
  const model = new SessionModel({ ...hello, capabilities: ['create', 'inspect'] });
  create(model);
  const ref = inspect(model);
  assert.equal(model.enqueue({ ...command('press', 'p'), timeoutMs: 10, ref })?.error.code, 'UNSUPPORTED');
});

test('timeouts before and after dispatch differ, press is never replayed', () => {
  let now = 0;
  const model = new SessionModel(hello, () => now);
  create(model);
  const ref = inspect(model);
  const press = { ...command('press', 'p'), ref, timeoutMs: 100 };
  assert.equal(model.enqueue({ ...press, requestId: 'q' }), undefined);
  const pending = send(model, command('press', 'p'), { ref });
  assert.equal(model.dispatch('p'), undefined);
  now = 100;
  const queued = model.dispatch('q');
  assert.ok(queued && 'error' in queued && queued.error.outcome === 'rejected');
  const late = { ...pending, action: { method: 'native', handlerDelivered: 'yes', changeObserved: 'yes', nativeConfirmed: 'yes' } };
  const timeout = model.receive(late);
  assert.ok(timeout && !timeout.ok && timeout.error.code === 'TIMEOUT' && timeout.error.outcome === 'unknown');
  assert.equal(model.receive(late), undefined);
  assert.equal(model.enqueue(press)?.error.code, 'DUPLICATE_REQUEST');
  send(model, command('inspect', 'no-answer'));
  now = 201;
  assert.deepEqual(model.expire().map(f => f.requestId), ['no-answer']);
  assert.deepEqual(model.expire(), []);
});

test('a competing show cannot steal the window and destroy frees it', () => {
  const model = new SessionModel(hello);
  create(model, 'left');
  create(model, 'right');
  const show = send(model, command('show', 'first', 'left'));
  const other = { ...command('show', 'second', 'right'), timeoutMs: 100 };
  assert.equal(model.enqueue(other), undefined);
  const denied = model.dispatch('second');
  assert.ok(denied && 'error' in denied && denied.error.code === 'WINDOW_BUSY');
  assert.deepEqual(model.receive(show), show);
  assert.equal(model.enqueue({ ...other, requestId: 'third' })?.error.code, 'WINDOW_BUSY');
  model.receive(send(model, command('destroy', 'remove', 'left')));
  model.receive(send(model, command('show', 'fourth', 'right')));
  assert.equal(model.list()[0]?.shown, true);
  model.receive(send(model, command('hide', 'hide', 'right')));
  assert.equal(model.list()[0]?.shown, false);
});

test('retired generations do not emit timeouts or consume late responses', () => {
  let now = 0;
  const model = new SessionModel(hello, () => now);
  create(model);
  const late = send(model, command('inspect', 'late'));
  send(model, command('inspect', 'lost'));
  model.receive({ ...send(model, command('reset', 'reset')), nextGeneration: 2 });
  now = 101;
  assert.equal(model.receive({ ...late, tree: tree(5) }), undefined);
  assert.deepEqual(model.expire(), []);
});

test('only one lifecycle change per session may be in flight', () => {
  const model = new SessionModel(hello);
  const args = { name: 'alias', project: '/work' };
  const first = send(model, command('create', 'first'), args);
  assert.equal(model.enqueue({ ...command('create', 'second'), ...args, timeoutMs: 100 }), undefined);
  const duplicate = model.dispatch('second');
  assert.ok(duplicate && 'error' in duplicate && duplicate.error.code === 'SESSION_BUSY');
  model.receive(first);
  send(model, command('reset', 'reset'));
  assert.equal(model.enqueue({ ...command('destroy', 'destroy'), timeoutMs: 100 }), undefined);
  const raced = model.dispatch('destroy');
  assert.ok(raced && 'error' in raced && raced.error.code === 'SESSION_BUSY');
  create(model, 'independent');
});

test('sweeping after reset or destroy reports queued stale commands exactly once', () => {
  for (const op of ['reset', 'destroy'] as const) {
    const model = new SessionModel(hello, () => 0);
    create(model);
    assert.equal(model.enqueue({ ...command('inspect', 'queued'), timeoutMs: 100 }), undefined);
    const reply = send(model, command(op, 'transition'));
    model.receive(op === 'reset' ? { ...reply, nextGeneration: 2 } : reply);
    assert.deepEqual(model.expire().map(f => [f.requestId, f.error.code, f.error.outcome]),
      [['queued', 'STALE_SESSION', 'rejected']]);
    assert.equal(model.dispatch('queued'), undefined);
    assert.deepEqual(model.expire(), []);
  }
});

test('window changes block reset and destroy only for their own session', () => {
  for (const op of ['show', 'hide'] as const) {
    const model = new SessionModel(hello);
    create(model);
    create(model, 'b');
    if (op === 'hide') model.receive(send(model, command('show', 'initial')));
    const active = send(model, command(op, 'window'));
    for (const change of ['reset', 'destroy'] as const) {
      assert.equal(model.enqueue({ ...command(change, change), timeoutMs: 100 }), undefined);
      const denied = model.dispatch(change);
      assert.ok(denied && 'error' in denied && denied.error.code === 'SESSION_BUSY');
    }
    model.receive(send(model, command('destroy', 'other', 'b')));
    model.receive(active);
    assert.equal(model.list()[0]?.shown, op === 'show');
  }
});

test('unknown create outcome prevents address reuse, unknown show blocks window transfers', () => {
  let now = 0;
  const model = new SessionModel(hello, () => now);
  create(model, 'b');
  const args = { name: 'a', project: '/a' };
  send(model, command('create', 'first'), args);
  now = 101;
  assert.equal(model.expire()[0]?.error.outcome, 'unknown');
  assert.equal(model.enqueue({ ...command('create', 'retry'), ...args, timeoutMs: 100 })?.error.code, 'SESSION_BUSY');
  const show = send(model, command('show', 'show', 'b'));
  model.receive({ ...show, ok: false, error: { code: 'TIMEOUT', reason: 'lost', outcome: 'unknown' } });
  create(model, 'c');
  assert.equal(model.enqueue({ ...command('show', 'second', 'c'), timeoutMs: 100 })?.error.code, 'WINDOW_BUSY');
});

test('uncertain destruction of the visible session blocks all window operations', () => {
  const model = new SessionModel(hello);
  create(model);
  create(model, 'b');
  model.receive(send(model, command('show', 'visible')));
  const destroy = send(model, command('destroy', 'destroy'));
  model.receive({ ...destroy, ok: false, error: { code: 'TIMEOUT', reason: 'lost', outcome: 'unknown' } });
  const refusal = model.enqueue({ ...command('hide', 'hide', 'b'), timeoutMs: 100 });
  assert.equal(refusal?.error.code, 'WINDOW_BUSY');
  assert.match(refusal!.error.reason, /unknown/);
  inspect(model, 'b');
});
