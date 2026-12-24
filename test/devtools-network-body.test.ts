import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';

const createHandlers = createRequire(import.meta.url)(resolve('src/devtools/embedded-handlers.cjs'));

function fixture() {
  class Xhr extends EventTarget {
    readyState = 0;
    status = 200;
    responseType = '';
    response: unknown;
    open(_method: string, _url: string) { this.readyState = 1; }
    send() { this.readyState = 4; }
  }
  class AppBlob {
    size = 8;
    closed = false;
    close() { this.closed = true; }
  }
  const jobs: Reader[] = [];
  class Reader {
    result = '{"count":7,"password":"hidden"}';
    onload!: () => void;
    onerror!: () => void;
    aborted = false;
    abort() { this.aborted = true; }
    readAsText(_blob: AppBlob, encoding: string) {
      assert.equal(encoding, 'UTF-8');
      jobs.push(this);
    }
  }
  const timers = new Set<() => void>();
  const global = { performance, XMLHttpRequest: Xhr, Blob: AppBlob, FileReader: Reader as typeof Reader | undefined,
    setTimeout(fn: () => void) { timers.add(fn); return fn; },
    clearTimeout(fn: () => void) { timers.delete(fn); } };
  const handlers = createHandlers(global);
  const scope = { runtime: 'runtime', connectionId: 'connection' };
  handlers.installNetwork();
  handlers.configure({ scope, platform: 'ios' }, () => {});
  function log(mode = 'read') {
    return handlers.dispatch({ op: 'network', mode }, { ...scope, timeoutMs: 500, signal: new AbortController().signal });
  }
  function send(response: unknown, type = 'blob') {
    const xhr = new Xhr();
    xhr.open('GET', 'https://shop.example/catalog');
    xhr.responseType = type;
    xhr.send();
    xhr.response = response;
    xhr.dispatchEvent(new Event('loadend'));
    return log().requests.at(-1).response;
  }
  return { global, send, log, AppBlob, jobs, timers };
}

test('decoded text is bounded by UTF-8 bytes and application-owned objects are never traversed', () => {
  const { send } = fixture();
  const text = '{"title":"' + 'é'.repeat(32762) + '"}';
  assert.equal(Buffer.byteLength(text), 65536);
  assert.equal(send(text, 'text').state, 'ready');
  assert.equal(send(text + ' ', 'text').state, 'tooLarge');
  let touched = false;
  const value = { get count() { touched = true; return 1; }, toJSON() { touched = true; } };
  assert.equal(send(value, 'json').state, 'unsupported');
  assert.equal(send(value, 'arraybuffer').state, 'unsupported');
  assert(!touched);
});

test('unreadable, oversized and empty Blobs do not start readers or change app ownership', () => {
  const { send, AppBlob, jobs, global } = fixture();
  const blob = new AppBlob();
  blob.size = 65537;
  assert.equal(send(blob).state, 'tooLarge');
  blob.size = 0;
  assert.equal(send(blob).state, 'empty');
  global.FileReader = undefined;
  blob.size = 8;
  assert.equal(send(blob).state, 'unavailable');
  Object.defineProperty(blob, 'size', { get() { throw Error('closed'); } });
  assert.equal(send(blob).state, 'unavailable');
  assert.equal(jobs.length, 0);
  assert(!blob.closed);
});

test('reader failures, timeout and clear isolate late callbacks from reused row IDs', () => {
  const { send, AppBlob, jobs, timers, log } = fixture();
  const blob = new AppBlob();
  assert.equal(send(blob).state, 'pending');
  jobs[0]!.onerror();
  assert.equal(log().requests[0].response.state, 'failed');
  send(blob);
  const late = jobs[1]!.onload;
  for (const fire of timers) fire();
  assert(jobs[1]!.aborted);
  assert.equal(log().requests[1].response.state, 'timeout');
  send(blob);
  const stale = jobs[2]!.onload;
  log('clear');
  assert(jobs[2]!.aborted);
  send(blob);
  late();
  stale();
  assert.equal(log().requests[0].response.state, 'pending');
  jobs[3]!.onload();
  assert.equal(log().requests[0].response.shape[1].value, 7);
  assert.doesNotMatch(JSON.stringify(log()), /password|hidden/);
  assert.equal(timers.size, 0);
  assert(!blob.closed);
});
