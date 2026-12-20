import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, host } from './devtools-fixture.js';

class XHR extends EventTarget {
  readyState = 0;
  status = 0;
  open(_method: string, _url = '') { this.readyState = 1; }
  send(_body?: unknown) { this.readyState = 2; }
  finish(status: number, event?: string) {
    this.status = status;
    if (event) this.dispatchEvent(new Event(event));
    this.dispatchEvent(new Event('loadend'));
  }
}

const begin = { op: 'beginAction', tag: 7, kind: 'press', actionId: 'a' };
const end = { ...begin, op: 'endAction' };
const trace = { op: 'trace', recordingId: 't', actionId: 'a' };
const network = { op: 'network', mode: 'read' };

function sample() {
  // The XHR prototype, just like the global hook, is private to a runtime.
  class PrivateXHR extends XHR { override open(method: string, url?: string) { super.open(method, url); } }
  const app = fixture({ XMLHttpRequest: PrivateXHR });
  const target = { __nativeTag: 7 };
  const child = host(7);
  Object.assign(child.stateNode.canonical, { publicInstance: target });
  app.commit({ current: { child } });
  return { ...app, XHR: PrivateXHR, event: { target, currentTarget: target } };
}

test('delivery requires a real callback on the matching public Fabric instance', () => {
  const { api, read, send, event, tick } = sample();
  assert.equal(read(begin).armed, true);
  assert.equal(send(begin).code, 'SESSION_BUSY');
  const different = { __nativeTag: 7 };
  api.call('press', { target: different, currentTarget: different }, () => {}, undefined, event);
  api.call('fill', event, () => {}, undefined, 'PRIVATE');
  assert.equal(read(end).handlerDelivered, 'unknown');
  read(begin);
  assert.equal(read({ ...end, actionId: 'other' }).handlerDelivered, 'unknown');
  const receiver = {};
  const result = api.call('press', event, function (this: object, arg: object) {
    assert.equal(this, receiver);
    assert.equal(arg, event);
    return 42;
  }, receiver, event);
  assert.equal(result, 42);
  assert.equal(read(end).handlerDelivered, 'yes');
  assert.equal(read(end).handlerDelivered, 'unknown');
  read(begin);
  tick(1001);
  api.call('press', event, () => {}, undefined, event);
  assert.equal(read(end).handlerDelivered, 'unknown');
  read({ ...begin, kind: 'fill' });
  const error = new Error('PRIVATE');
  assert.throws(() => api.call('fill', event, () => { throw error; }, receiver, 'PRIVATE'), e => e === error);
  assert.equal(read({ ...end, kind: 'fill' }).handlerDelivered, 'yes');
});

test('async handler, dispatch, XHR and response preserve action without touching raw payloads', async () => {
  const { api, read, event, XHR, tick } = sample();
  const other = sample();
  read({ ...trace, mode: 'start' });
  read(begin);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const request = new XHR();
  const task = api.call('press', event, async () => {
    const captured = api.enter();
    try {
      await pending;
      api.site(() => {}, 'dispatch', 'App.tsx', 2, 1, captured)('PRIVATE');
      api.site(() => {
        request.open('POST', 'https://PRIVATE:PRIVATE@localhost/PRIVATE?q=PRIVATE');
        request.send({ token: 'PRIVATE' });
      }, 'fetch', 'App.tsx', 3, 1, captured)();
    } finally { api.leave(captured); }
  }, undefined, event);
  assert.equal(read(end).handlerDelivered, 'yes');
  assert.equal(read({ ...trace, mode: 'read' }).pendingHandlers, 1);
  finish();
  await task;
  const mid = read({ ...trace, mode: 'read' });
  assert.equal(mid.pendingHandlers, 0);
  assert.equal(mid.pendingRequests, 1);
  assert.equal(read(network).requests[0].actionId, 'a');
  assert.equal(other.read(network).requests.length, 0);
  tick(3);
  request.finish(404);
  const done = read({ ...trace, mode: 'stop' });
  assert.equal(done.pendingRequests, 0);
  assert.deepEqual(done.events.map((e: any) => e.type), ['action', 'handler', 'dispatch', 'request', 'response']);
  assert.equal(done.events.at(-1).status, 404);
  assert.equal(read(network).requests[0].durationMs, 3);
  assert.doesNotMatch(JSON.stringify([mid, done, read(network)]), /PRIVATE|localhost|https|token/);
});

test('bounded XHR history, clear and old completions cannot affect the next trace', () => {
  const { XHR, read } = sample();
  read({ ...trace, mode: 'start' });
  const old = new XHR();
  old.open('PRIVATE');
  old.send();
  assert.equal(read(network).requests[0].method, 'OTHER');
  read({ ...trace, mode: 'stop' });
  read({ ...network, mode: 'clear' });
  const next = { ...trace, recordingId: 'next' };
  read({ ...next, mode: 'start' });
  old.finish(200);
  assert.equal(read({ ...next, mode: 'stop' }).events.length, 0);
  for (let i = 0; i < 110; i++) {
    const xhr = new XHR();
    xhr.open('get');
    xhr.send();
    xhr.finish(0, 'abort');
  }
  const result = read(network);
  assert.equal(result.dropped, 10);
  assert.equal(result.pendingRequests, 0);
  assert.equal(result.requests.length, 100);
  assert.equal(result.requests[0].state, 'abort');
});

test('arming a target does not read unrelated component types or application data', () => {
  const app = fixture();
  let reads = 0;
  const child: any = host(7);
  for (let i = 0; i < 500; i++) {
    child.sibling = { tag: 0, get type() { reads++; return function Row() {}; }, sibling: child.sibling };
  }
  app.commit({ current: { child } });
  assert.equal(app.read(begin).armed, true);
  assert.equal(reads, 0);
});

test('the same tags, XHR IDs and trace IDs in ten runtimes stay independent', () => {
  const contexts = Array.from({ length: 10 }, sample);
  for (const app of contexts) {
    app.read({ ...trace, mode: 'start' });
    app.read(begin);
  }
  for (const [i, app] of contexts.entries()) {
    if (i % 2) app.api.call('press', app.event, () => {}, undefined, app.event);
    const request = new app.XHR();
    request.open('GET');
    request.send();
    request.finish(200 + i);
  }
  for (const [i, app] of contexts.entries()) {
    assert.equal(app.read(end).handlerDelivered, i % 2 ? 'yes' : 'unknown');
    assert.deepEqual(app.read(network).requests.map((r: any) => [r.id, r.status]), [[1, 200 + i]]);
    const events = app.read({ ...trace, mode: 'stop' }).events;
    assert.equal(events.at(-1).status, 200 + i);
    assert.equal(events.filter((e: any) => e.type === 'handler').length, i % 2);
  }
});

test('Fabric delivery can follow endAction, while an ignored action stays unknown', () => {
  const { runtime, request, replies, read, event, api } = sample();
  const frames: Array<() => void> = [];
  runtime.requestAnimationFrame = (fn: () => void) => frames.push(fn);
  for (const delivered of [true, false]) {
    read(begin);
    request(JSON.stringify({ ...end, id: 'finish', timeoutMs: 1000 }));
    assert.equal(replies.length, 0);
    frames.shift()!();
    if (delivered) api.call('press', event, () => {}, undefined, event);
    frames.shift()!();
    assert.equal(JSON.parse(replies.pop()!).result.handlerDelivered, delivered ? 'yes' : 'unknown');
    assert.equal(frames.length, 0);
  }
});

test('cancelled input releases its observation before the next frame', () => {
  const { runtime, read, event, api } = sample();
  const frames: unknown[] = [];
  runtime.requestAnimationFrame = (fn: unknown) => frames.push(fn);
  read({ ...trace, mode: 'start' });
  read(begin);
  assert.equal(read({ ...end, cancel: true }).handlerDelivered, 'unknown');
  api.call('press', event, () => {}, undefined, event);
  assert.deepEqual(read({ ...trace, mode: 'stop' }).events.map((e: any) => e.type), ['action']);
  assert.equal(read({ ...begin, actionId: 'next' }).armed, true);
  assert.equal(frames.length, 0);
});
