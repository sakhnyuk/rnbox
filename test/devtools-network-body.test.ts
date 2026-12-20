import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync, gunzipSync } from 'node:zlib';

const load = createRequire(join(process.cwd(), 'src/devtools/metro.cjs'));
const policy = load('./network-policy.cjs')();
const createBody = load('./network-body.cjs');
const origin = 'http://127.0.0.1:4317';
const url = origin + '/tasks/101';
const allow = (address: unknown) => !!policy.match(address, origin, ['tasks', '101'], []);
const paths = ['/important'];
const mime = 'application/json';
const payload = '{"important":false,"secret":"PRIVATE"}';

class Blob {
  closed = false;
  length = 40;
  get size() {
    if (this.closed) throw Error('PRIVATE');
    return this.length;
  }
  close() { this.closed = true; }
}

function sample() {
  const timers = new Set<() => void>();
  const readers: Reader[] = [];
  class Reader {
    result = '';
    onload?: () => void;
    onabort?: () => void;
    onerror?: () => void;
    aborted = false;
    constructor() { readers.push(this); }
    readAsText(blob: Blob, encoding: string) {
      assert.equal(encoding, 'UTF-8');
      if (blob.closed) throw Error('PRIVATE');
    }
    abort() { this.aborted = true; this.onabort?.(); }
  }
  const global: any = {
    Blob, FileReader: Reader,
    setTimeout(f: () => void) { timers.add(f); return f; },
    clearTimeout(f: () => void) { timers.delete(f); },
  };
  const body = createBody(global, policy);
  const events: any[] = [];
  function read(value: unknown, options = {}, key = 1) {
    const xhr = {
      responseURL: url, responseType: value instanceof Blob ? 'blob' : 'text',
      getResponseHeader(name: string) { assert.equal(name, 'content-type'); return mime; },
      get response() { return value; },
      ...options,
    };
    body.response(xhr, allow, paths, key, (event: any) => events.push(event));
    return events.at(-1);
  }
  return { readers, timers, body, global, events, read };
}

test('MIME and final URL gate response access before reading any content', () => {
  const { body, readers } = sample();
  let headers = 0, reads = 0;
  function run(responseURL: unknown, type = mime, responseType = 'blob') {
    const events: any[] = [];
    body.response({
      responseURL, responseType,
      getResponseHeader() { headers++; return type; },
      get response() { reads++; return new Blob(); },
    }, allow, paths, 1, (event: any) => events.push(event));
    return events;
  }
  for (const target of [undefined, null, '', url + '#PRIVATE', origin + '/tasks/102', url.replace('127.0.0.1', 'evil.test')]) {
    assert.deepEqual(run(target), [{kind: 'denied'}]);
  }
  assert.equal(headers, 0);
  for (const type of ['', 'text/plain', 'application/jsonp', 'application/json; charset=utf-16',
    'application/json; charset=utf-8; charset=gbk', 'application/json, text/html', 'multipart/form-data']) {
    assert.deepEqual(run(url, type), [{kind: 'unsupported'}]);
  }
  for (const responseType of ['arraybuffer', 'document', 'json']) {
    assert.deepEqual(run(url, mime, responseType), [{kind: 'unsupported'}]);
  }
  assert.equal(reads, 0);
  assert.equal(readers.length, 0);
});

test('no JSON pointers skips byte counting, projection and response access after checking the final URL', () => {
  const unexpected = () => assert.fail('unexpected body access');
  const body = createBody({}, {bytes: unexpected, project: unexpected});
  assert.deepEqual(body.request(payload, mime, []), {kind:'notRequested'});
  const events: unknown[] = [];
  for (const responseURL of [url, undefined, 'https://other.test/profile']) {
    body.response({
      responseURL, getResponseHeader() { return mime; },
      get responseType() { return unexpected(); },
      get response() { return unexpected(); },
    }, allow, [], 1, (event: unknown) => events.push(event));
  }
  assert.deepEqual(events, [{kind:'notRequested'}, {kind:'denied'}, {kind:'denied'}]);
});

test('small JSON text and structured +json use decoded UTF-8 bytes and never copy the input', () => {
  const { body, read, events } = sample();
  const expected = {kind: 'ready', size: Buffer.byteLength(payload), fields: [['/important', false]]};
  assert.deepEqual(read(payload), expected);
  assert.deepEqual(body.request(payload, 'Application/merge-patch+json; charset="UTF-8"', paths), expected);
  assert.deepEqual(body.request(payload, 'text/plain', paths), {kind: 'unsupported'});
  assert.deepEqual(body.request({ get size() { return assert.fail(); }, toJSON() { assert.fail(); } }, mime, paths), {kind: 'unsupported'});
  assert.equal(read('').kind, 'empty');
  assert.equal(read(' ').kind, 'invalid');
  assert.equal(read('{"PRIVATE":').kind, 'invalid');
  assert.equal(read(payload.padEnd(65536)).kind, 'ready');
  assert.equal(read(payload.padEnd(65537)).kind, 'limit');
  assert.equal(read('я'.repeat(32769)).kind, 'limit');
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|secret/);
});

test('closed or oversized Blob, missing FileReader and read failure never close the application Blob', () => {
  const { read, readers, events, global, timers } = sample();
  const closed = new Blob();
  closed.close();
  assert.equal(read(closed).kind, 'unavailable');
  const blob = new Blob();
  blob.length = 65537;
  assert.equal(read(blob).kind, 'limit');
  blob.length = 0;
  assert.equal(read(blob).kind, 'empty');
  assert.equal(readers.length, 0);
  blob.length = 40;
  assert.equal(read(blob).kind, 'pending');
  blob.close();
  readers[0]!.onerror!();
  assert.equal(events.at(-1).kind, 'unavailable');
  global.FileReader = class { readAsText() { throw Error('PRIVATE'); } };
  assert.equal(read(new Blob()).kind, 'unavailable');
  global.FileReader = undefined;
  const other = new Blob();
  assert.equal(read(other).kind, 'unavailable');
  assert.equal(other.closed, false);
  assert.equal(timers.size, 0);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
});

test('readers are bounded, revocable and isolated even when callbacks arrive after key reuse', () => {
  const { read, readers, events, timers, body } = sample();
  const other = sample();
  const blob = new Blob();
  for (let i = 0; i < 4; i++) assert.equal(read(blob, {}, i).kind, 'pending');
  assert.equal(read(blob, {}, 4).kind, 'overloaded');
  assert.equal(readers.length, 4);
  assert.equal(other.read(blob).kind, 'pending');
  const late = readers[0]!.onload!;
  const oldTimer = [...timers][0]!;
  body.cancel(0);
  assert.equal(readers[0]!.aborted, true);
  assert.equal(timers.size, 3);
  assert.equal(read(blob, {}, 0).kind, 'pending');
  const count = events.length;
  oldTimer();
  late();
  assert.equal(events.length, count);
  const last = readers.at(-1)!;
  last.result = payload;
  last.onload!();
  assert.deepEqual(events.at(-1), {kind: 'ready', size: blob.size, fields: [['/important', false]]});
  assert.equal(timers.size, 3);
  readers[1]!.result = 'я'.repeat(32769);
  readers[1]!.onload!();
  assert.equal(events.at(-1).kind, 'limit');
  const afterStop = readers[2]!.onload!;
  body.reset();
  body.reset();
  const stopped = events.length;
  afterStop();
  assert.equal(events.length, stopped);
  assert.equal(timers.size, 0);
  assert.equal(other.timers.size, 1);
  for (const r of readers) assert.ok(!r.onload && !r.onerror && !r.onabort);
  assert.equal(blob.closed, false);
  [...other.timers][0]!();
  assert.equal(other.events.at(-1).kind, 'timeout');
  assert.equal(other.timers.size, 0);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|secret/);
});

test('gzip after platform decoding reports the UTF-8 representation, not transfer bytes', () => {
  const { read } = sample();
  const text = JSON.stringify({important:'значение', notes:'PRIVATE'.repeat(100)});
  const compressed = gzipSync(text);
  const decoded = gunzipSync(compressed).toString('utf8');
  const event = read(decoded);
  assert.deepEqual(event.fields, [['/important','значение']]);
  assert.equal(event.size, Buffer.byteLength(text));
  assert.notEqual(event.size, compressed.length);
});
