import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

const load = createRequire(join(process.cwd(), 'src/devtools/metro.cjs'));
const createEvents = load('./events.cjs');

function sample() {
  const error = Error('PRIVATE');
  const result = Promise.resolve('PRIVATE');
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
  const original = XHR.prototype.setRequestHeader;
  const events = createEvents({global: {XMLHttpRequest: XHR}, now: () => 15, fail: assert.fail});
  events.observeNetwork();
  const read = (mode = 'read') => events.network({mode});
  return { XHR, read, events, result, error, original };
}

test('reopening XHR ends the previous observation without completing the new request twice', () => {
  const { XHR, read, result, error } = sample();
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
  const { XHR, read, error, result } = sample();
  const xhr = new XHR();
  xhr.open('POST', 'PRIVATE');
  xhr.failObserve = true;
  assert.equal(xhr.send(error), result);
  assert.equal(read().pendingRequests, 0);
  assert.equal(read().dropped, 1);
  assert.deepEqual(read().requests, []);
  xhr.failObserve = false;
  xhr.failSend = true;
  xhr.open('PUT', 'PRIVATE');
  assert.throws(() => xhr.send(error), e => e === error);
  assert.equal(read().requests.at(-1).state, 'error');
  assert.equal(read().pendingRequests, 0);
});

test('plain metadata keeps the header method and never includes details', () => {
  const { XHR, read, original, error } = sample();
  assert.equal(XHR.prototype.setRequestHeader, original);
  const xhr = new XHR();
  xhr.open('GET', 'PRIVATE');
  xhr.setRequestHeader('Authorization', 'PRIVATE');
  xhr.send(error);
  xhr.finish(200);
  assert.deepEqual(JSON.parse(JSON.stringify(read())), {
    source: 'xhr', pendingRequests: 0, dropped: 0,
    requests: [{id: 1, method: 'GET', state: 'done', ms: 15, durationMs: 0, status: 200}],
  });
});

test('Hosted metadata preserves the fetch source and application results across clear', () => {
  const { XHR, read, result, error, events } = sample();
  const a = new XHR(), b = new XHR();
  assert.throws(() => a.open('throw', 'PRIVATE'), e => e === error);
  assert.equal(a.open('patch', 'PRIVATE'), a);
  assert.throws(() => a.setRequestHeader('throw', 'PRIVATE'), e => e === error);
  assert.equal(a.setRequestHeader('content-type', 'PRIVATE'), 'PRIVATE');
  const fetch = events.helpers.site(() => a.send(error), 'fetch', 'src/client.ts', 12, 3);
  assert.equal(fetch(), result);
  assert.equal(a.responseType, 'blob');
  assert.deepEqual(read().requests[0].source, {file: 'src/client.ts', line: 12, column: 3});
  read('clear');
  b.open('PATCH', 'PRIVATE');
  b.send(error);
  b.finish(503);
  a.finish(422);
  assert.equal(read().pendingRequests, 0);
  assert.equal(read().requests[0].source, undefined);
  assert.deepEqual(read().requests.map((r: any) => r.id), [2]);
  assert.doesNotMatch(JSON.stringify(read()), /PRIVATE/);
});

test('native terminal events finish once and never depend on HTTP success', () => {
  const { XHR, read, error } = sample();
  for (const event of ['abort', 'timeout', 'error']) {
    const xhr = new XHR();
    xhr.open('GET', 'PRIVATE');
    xhr.send(error);
    xhr.finish(0, event);
    xhr.finish(201);
    assert.equal(read().requests.at(-1).state, event);
  }
  assert.equal(read().requests.length, 3);
});

test('saved error and loadend callbacks cannot mutate a reused XHR or its old result', () => {
  const { XHR, read, error } = sample();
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
  assert.deepEqual(read().requests.map((r: any) => r.status), [200, 401]);
});

const first = 'https://shop.example/catalog';
const second = 'https://other.example/stock';

function reentrant() {
  const error = Error('PRIVATE');
  class XHR extends EventTarget {
    readyState = 0;
    url = '';
    onreadystatechange?: () => void;
    onHeader?: () => void;
    onListen?: () => void;
    listeners = 0;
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
      this.listeners++;
    }
    override removeEventListener(type: string, fn: EventListener) {
      super.removeEventListener(type, fn);
      this.listeners--;
    }
    send(_body: string) {
      if (this.readyState !== 1) throw error;
      this.readyState = 2;
      return this.url;
    }
  }

  const handlers = load('./embedded-handlers.cjs')({ XMLHttpRequest: XHR, performance, setTimeout, clearTimeout });
  const scope = { runtime: 'runtime', connectionId: 'connection' };
  handlers.installNetwork();
  handlers.configure({ scope, platform: 'android' }, () => {});
  const read = () => handlers.dispatch({ op: 'network', mode: 'read' },
    { ...scope, signal: new AbortController().signal, timeoutMs: 500 });
  return { xhr: new XHR(), error, read, handlers };
}

test('a synchronous OPENED callback owns the method, URL, headers and body', () => {
  const { xhr, read } = reentrant();
  xhr.onreadystatechange = () => {
    if (xhr.url === first) {
      xhr.abort();
      xhr.open('PATCH', second);
    }
  };
  assert.equal(xhr.open('POST', first), first);
  xhr.setRequestHeader('x-zone', 'north');
  assert.equal(xhr.send('{"count":7}'), second);
  const { requests } = read();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'PATCH');
  assert.equal(requests[0].url, second);
  assert.equal(requests[0].request.shape[1].value, 7);
  assert.deepEqual(requests[0].headers.request, [{ name: 'x-zone', value: 'north' }]);
});

test('a throwing nested open cannot attribute its send to the outer request', () => {
  const { xhr, read, error } = reentrant();
  xhr.onreadystatechange = () => {
    if (xhr.url === first) {
      xhr.abort();
      assert.throws(() => xhr.open('fail', second), e => e === error);
    }
  };
  xhr.open('PATCH', first);
  assert.equal(xhr.send('{}'), second);
  assert.deepEqual(read().requests, []);
});

test('a throwing outer open cannot restore an old attempt after a successful nested open', () => {
  const { xhr, error, read } = reentrant();
  xhr.open('PATCH', first);
  xhr.abort();
  xhr.onreadystatechange = () => {
    if (xhr.url === first) {
      xhr.abort();
      xhr.open('POST', second);
    }
  };
  assert.throws(() => xhr.open('fail', first), e => e === error);
  assert.equal(xhr.send('{}'), second);
  assert.equal(read().requests[0].method, 'POST');
  assert.equal(read().requests[0].url, second);
});

test('a reentrant open cannot claim a header from the previous request', () => {
  const { xhr, read } = reentrant();
  xhr.open('POST', first);
  xhr.onHeader = () => {
    xhr.abort();
    xhr.open('PATCH', second);
  };
  assert.equal(xhr.setRequestHeader('x-zone', 'north'), 'north');
  assert.equal(xhr.send('{}'), second);
  assert.deepEqual(read().requests[0].headers.request, []);
});

test('open during listener installation leaves no pending row or orphan listener', () => {
  const { xhr, read } = reentrant();
  xhr.open('POST', first);
  xhr.onListen = () => {
    if (xhr.url === first) {
      xhr.abort();
      xhr.open('PATCH', second);
    }
  };
  assert.equal(xhr.send('{}'), second);
  assert.equal(xhr.listeners, 0);
  xhr.dispatchEvent(new Event('loadend'));
  assert.deepEqual(read().requests, []);
  assert.equal(read().pendingRequests, 0);
  assert.equal(read().dropped, 1);
});

test('a failed reopen cannot attach another response to the previous request', () => {
  const { xhr, read, error } = reentrant();
  xhr.open('PATCH', first);
  xhr.send('{}');
  xhr.abort();
  assert.throws(() => xhr.open('fail', second), e => e === error);
  xhr.send('{}');
  Object.assign(xhr, { status: 200, response: '{"count":41}' });
  xhr.dispatchEvent(new Event('loadend'));
  const { requests, pendingRequests } = read();
  assert.equal(pendingRequests, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].state, 'abort');
  assert.equal(requests[0].status, undefined);
  assert.equal(requests[0].response.state, 'failed');
});

test('replacement of the installed header observer withdraws live XHR support', () => {
  const { xhr, handlers, read } = reentrant();
  assert.equal(handlers.ready().networkSources.xhr, 'ready');
  Object.getPrototypeOf(xhr).setRequestHeader = () => {};
  assert.equal(handlers.ready().networkSources, undefined);
  assert.throws(read, { code: 'UNAVAILABLE' });
});
