import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

const load = createRequire(join(process.cwd(), 'src/devtools/metro.cjs'));
const createEvents = load('./events.cjs');

function sample(observe = true) {
  const error = Error('PRIVATE');
  const result = Promise.resolve('PRIVATE');
  const calls: string[] = [];
  const rows: any[] = [];
  class XHR extends EventTarget {
    readyState = 0;
    status = 0;
    failSend = false;
    failObserve = false;
    saved = new Map<string, EventListener>();
    responseType = 'blob';
    get response() { return assert.fail('metadata must not read a body'); }
    override addEventListener(type: string, fn: EventListener) {
      if (this.failObserve) throw error;
      assert.ok(['abort', 'timeout', 'error', 'loadend'].includes(type));
      super.addEventListener(type, fn);
      this.saved.set(type, fn);
    }
    open(method: string, url: string) {
      assert.equal(url, 'PRIVATE');
      if (method === 'throw') throw error;
      this.readyState = 1;
      return this;
    }
    setRequestHeader(name: string, value: string) {
      if (name === 'throw') throw error;
      return value;
    }
    send(data: unknown) {
      assert.equal(data, error);
      if (this.failSend || this.readyState !== 1) throw error;
      this.readyState = 2;
      return result;
    }
    finish(status: number, event?: string) {
      this.status = status;
      if (event) this.dispatchEvent(new Event(event));
      this.dispatchEvent(new Event('loadend'));
    }
  }
  const hooks = {
    active: () => true,
    open() { calls.push('open'); },
    header() { calls.push('header'); },
    send(_xhr: XHR, id: number, method: string, ms: number, source: unknown, body: unknown) {
      calls.push('send');
      rows.push({id, method, ms, source, same: body === error});
    },
    finish(_xhr: XHR, id: number, state: string, status: number, durationMs: number) {
      calls.push('finish');
      rows.push({id, state, status, durationMs});
    },
    disconnect() { calls.push('disconnect'); },
  };
  const original = XHR.prototype.setRequestHeader;
  const events = createEvents({global: {XMLHttpRequest: XHR}, now: () => 15, fail: assert.fail});
  events.observeNetwork(observe ? hooks : undefined);
  const read = (mode = 'read') => events.network({mode});
  return { XHR, read, events, result, calls, rows, error, original, hooks };
}

test('reopening XHR ends the previous observation without completing the new request twice', () => {
  const { XHR, read, result, error } = sample(false);
  const xhr = new XHR();
  xhr.open('get', 'PRIVATE');
  assert.equal(xhr.send(error), result);
  xhr.open('post', 'PRIVATE');
  xhr.send(error);
  assert.equal(read().pendingRequests, 1);
  xhr.finish(422);
  xhr.finish(500);
  assert.deepEqual(read().requests.map((r: any) => [r.state, r.status]), [['abort', undefined], ['done', 422]]);
  assert.equal(read().pendingRequests, 0);
});

test('observer failures cannot suppress send or mask an application exception', () => {
  const { XHR, read, error, result, hooks } = sample();
  const xhr = new XHR();
  xhr.open('POST', 'PRIVATE');
  xhr.failObserve = true;
  assert.equal(xhr.send(error), result);
  assert.equal(read().pendingRequests, 0);
  assert.equal(read().dropped, 1);
  assert.deepEqual(read().requests, []);
  xhr.failObserve = false;
  xhr.failSend = true;
  hooks.finish = () => { throw Error('observer'); };
  xhr.open('PUT', 'PRIVATE');
  assert.throws(() => xhr.send(error), e => e === error);
  assert.equal(read().requests.at(-1).state, 'error');
  assert.equal(read().pendingRequests, 0);
});

test('plain metadata keeps the header method and never includes details', () => {
  const { XHR, read, original, error, calls } = sample(false);
  assert.equal(XHR.prototype.setRequestHeader, original);
  const xhr = new XHR();
  xhr.open('GET', 'PRIVATE');
  xhr.setRequestHeader('Authorization', 'PRIVATE');
  xhr.send(error);
  xhr.finish(200);
  assert.deepEqual(calls, []);
  assert.deepEqual(JSON.parse(JSON.stringify(read())), {
    source: 'xhr', pendingRequests: 0, dropped: 0,
    requests: [{id: 1, method: 'GET', state: 'done', ms: 15, durationMs: 0, status: 200}],
  });
});

test('optional observer preserves application results and direct fetch source across metadata clear', () => {
  const { XHR, calls, rows, read, result, error, events } = sample();
  const a = new XHR(), b = new XHR();
  assert.throws(() => a.open('throw', 'PRIVATE'), e => e === error);
  assert.equal(a.open('patch', 'PRIVATE'), a);
  assert.throws(() => a.setRequestHeader('throw', 'PRIVATE'), e => e === error);
  assert.equal(a.setRequestHeader('content-type', 'PRIVATE'), 'PRIVATE');
  const fetch = events.helpers.site(() => a.send(error), 'fetch', 'src/client.ts', 12, 3);
  assert.equal(fetch(), result);
  assert.equal(a.responseType, 'blob');
  read('clear');
  b.open('PATCH', 'PRIVATE');
  b.send(error);
  b.finish(503);
  a.finish(422);
  assert.deepEqual(calls, ['open', 'header', 'send', 'open', 'send', 'finish', 'finish']);
  assert.deepEqual(rows, [
    {id: 1, method: 'PATCH', ms: 15, source: {file: 'src/client.ts', line: 12, column: 3}, same: true},
    {id: 2, method: 'PATCH', ms: 15, source: undefined, same: true},
    {id: 2, state: 'done', status: 503, durationMs: 0},
    {id: 1, state: 'done', status: 422, durationMs: 0},
  ]);
  assert.deepEqual(read().requests.map((r: any) => r.id), [2]);
  assert.doesNotMatch(JSON.stringify([rows, read()]), /PRIVATE/);
});

test('replacement revokes the optional observer and late loadend cannot reactivate it', () => {
  const { XHR, events, calls, error, read, original } = sample();
  assert.ok(events.detailsReady());
  const xhr = new XHR();
  xhr.open('GET', 'PRIVATE');
  xhr.send(error);
  const installed = XHR.prototype.setRequestHeader;
  XHR.prototype.setRequestHeader = original;
  assert.equal(events.detailsReady(), false);
  assert.equal(events.ready(), true);
  XHR.prototype.setRequestHeader = installed;
  xhr.finish(200);
  assert.deepEqual(calls, ['open', 'send', 'disconnect']);
  assert.equal(events.detailsReady(), false);
  assert.equal(read().requests[0].status, 200);
});

test('native terminal events finish once and never depend on HTTP success', () => {
  const { XHR, rows, error } = sample();
  for (const event of ['abort', 'timeout', 'error']) {
    const xhr = new XHR();
    xhr.open('GET', 'PRIVATE');
    xhr.send(error);
    xhr.finish(0, event);
    xhr.finish(201);
    assert.equal(rows.at(-1).state, event);
  }
  assert.equal(rows.length, 6);
});

test('saved error and loadend callbacks cannot mutate a reused XHR or its old result', () => {
  const { XHR, read, error, rows } = sample();
  const xhr = new XHR();
  xhr.open('POST', 'PRIVATE');
  xhr.send(error);
  const onError = xhr.saved.get('error')!;
  const onEnd = xhr.saved.get('loadend')!;
  xhr.finish(200);
  xhr.open('GET', 'PRIVATE');
  xhr.send(error);
  onError(new Event('error'));
  onEnd(new Event('loadend'));
  assert.equal(read().pendingRequests, 1);
  assert.deepEqual(read().requests.map((row: any) => row.state), ['done', 'pending']);
  xhr.finish(401);
  assert.deepEqual(rows.filter(r => r.state).map(r => r.status), [200, 401]);
});

const allowed = 'https://allowed.test/profile';
const denied = 'https://other.test/denied';

function reentrant() {
  const error = Error('PRIVATE');
  class XHR extends EventTarget {
    readyState = 0;
    url = '';
    onreadystatechange?: () => void;
    onHeader?: () => void;
    onListen?: () => void;
    open(method: string, url: string) {
      if (this.readyState !== 0) throw error;
      this.url = url;
      this.readyState = 1;
      this.onreadystatechange?.();
      if (method === 'fail') throw error;
      return url;
    }
    abort() { this.readyState = 0; }
    setRequestHeader(_name: string, value: string) {
      this.onHeader?.();
      return value;
    }
    override addEventListener(type: string, fn: EventListener) {
      this.onListen?.();
      super.addEventListener(type, fn);
    }
    send(_body: string) {
      if (this.readyState !== 1) throw error;
      this.readyState = 2;
      return this.url;
    }
  }

  let permitted = false;
  const completions: string[] = [];
  const opened: string[] = [], captured: string[] = [];
  const events = createEvents({global: {XMLHttpRequest: XHR}, now: () => 15, fail: assert.fail});
  events.observeNetwork({
    active: () => true,
    open(_xhr: XHR, method: string, url: string) {
      opened.push(url);
      permitted = method === 'PATCH' && url === allowed;
    },
    header(_xhr: XHR, _name: string, value: string) { if (permitted) captured.push(value); },
    send(_xhr: XHR, _id: number, _method: string, _ms: number, _site: unknown, data: string) {
      if (permitted) captured.push(data);
    },
    finish(_xhr: XHR, _id: number, state: string) { completions.push(state); },
  });
  return { xhr: new XHR(), opened, captured, completions, error, read: () => events.network({mode: 'read'}) };
}

for (const toAllowed of [false, true]) {
  test('synchronous OPENED callback wins over the outer open, inner allowed = ' + toAllowed, () => {
    const { xhr, opened, captured, read } = reentrant();
    const initial = toAllowed ? denied : allowed;
    const destination = toAllowed ? allowed : denied;
    xhr.onreadystatechange = () => {
      if (xhr.url === initial) {
        xhr.abort();
        xhr.open(toAllowed ? 'PATCH' : 'POST', destination);
      }
    };
    assert.equal(xhr.open(toAllowed ? 'POST' : 'PATCH', initial), initial);
    xhr.setRequestHeader('x-test', 'header');
    assert.equal(xhr.send('body'), destination);
    assert.deepEqual(opened, [destination]);
    assert.deepEqual(captured, toAllowed ? ['header', 'body'] : []);
    assert.equal(read().requests[0].method, toAllowed ? 'PATCH' : 'POST');
  });
}

test('a failed nested open cannot restore permissions from the outer open', () => {
  const { xhr, captured, opened, error } = reentrant();
  xhr.onreadystatechange = () => {
    if (xhr.url === allowed) {
      xhr.abort();
      assert.throws(() => xhr.open('fail', denied), e => e === error);
    }
  };
  xhr.open('PATCH', allowed);
  xhr.setRequestHeader('x-test', 'PRIVATE');
  assert.equal(xhr.send('PRIVATE'), denied);
  assert.deepEqual(captured, []);
  assert.deepEqual(opened, []);
});

test('a throwing outer open cannot restore an old attempt after a successful nested open', () => {
  const { xhr, captured, error, read } = reentrant();
  xhr.open('PATCH', allowed);
  xhr.abort();
  xhr.onreadystatechange = () => {
    if (xhr.url === allowed) {
      xhr.abort();
      xhr.open('POST', denied);
    }
  };
  assert.throws(() => xhr.open('fail', allowed), e => e === error);
  xhr.setRequestHeader('x-test', 'PRIVATE');
  assert.equal(xhr.send('PRIVATE'), denied);
  assert.deepEqual(captured, []);
  assert.equal(read().requests[0].method, 'POST');
});

test('a reentrant open cannot claim a header from the previous request', () => {
  const { xhr, captured } = reentrant();
  xhr.open('POST', denied);
  xhr.onHeader = () => {
    xhr.abort();
    xhr.open('PATCH', allowed);
  };
  assert.equal(xhr.setRequestHeader('x-test', 'PRIVATE'), 'PRIVATE');
  assert.equal(xhr.send('public'), allowed);
  assert.deepEqual(captured, ['public']);
});

test('observer installation interrupted by open does not forward the old send to the new profile', () => {
  const { xhr, captured, read } = reentrant();
  xhr.open('POST', denied);
  xhr.onListen = () => {
    if (xhr.url === denied) {
      xhr.abort();
      xhr.open('PATCH', allowed);
    }
  };
  xhr.send('PRIVATE');
  assert.deepEqual(captured, []);
  assert.equal(read().pendingRequests, 0);
});

test('a failed reopen cannot pass another response to the previous detail observer', () => {
  const { xhr, completions, error } = reentrant();
  xhr.open('PATCH', allowed);
  xhr.send('public');
  xhr.abort();
  assert.throws(() => xhr.open('fail', denied), e => e === error);
  xhr.send('PRIVATE');
  Object.assign(xhr, { status: 200 });
  xhr.dispatchEvent(new Event('loadend'));
  assert.deepEqual(completions, ['abort']);
});
