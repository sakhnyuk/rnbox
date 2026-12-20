import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

import { jsSignalSchema } from '../src/diagnostics-protocol.js';

const load = createRequire(import.meta.url);
const bundleId = '0123456789abcdef';
const secret = 'secret-query-token';
const frame = { file: 'http://127.0.0.1:8081/index.bundle?token=' + secret, lineNumber: 42, column: 0 };
function fixture() {
  const install = load('../../src/devtools/diagnostics.cjs');
  const records: any[] = [];
  let listener!: (data: object) => void;
  const calls: unknown[][] = [];
  const global = {
    __RNBoxBundleId: bundleId,
    RN$registerExceptionListener(fn: typeof listener) { assert.ok(!listener); listener = fn; },
    console: {
      error(...args: unknown[]) { calls.push(args); listener({name: 'console.error'}); return 7; },
      log(...args: unknown[]) { calls.push(args); },
      warn(...args: unknown[]) { calls.push(args); },
    },
  };
  const bridge = { diagnostic(json: string) {
    assert.ok(Buffer.byteLength(json) <= 4096);
    assert.ok(!json.includes(secret));
    records.push(JSON.parse(json));
  } };
  const diag = install(global);
  const connect = () => diag.connect(bridge);
  return { global, diag, records, calls, listener, connect, codes: () => records.map(r => jsSignalSchema.parse(r).code) };
}

test('early exceptions stay in their runtime, keep RN handlers and expose only generated coordinates', () => {
  const a = fixture(), b = fixture();
  const data = { message: secret, isFatal: true, stack: [frame], preventDefault: () => assert.fail() };
  a.listener(data);
  assert.equal(a.records.length, 0);
  a.connect();
  b.connect();
  assert.deepEqual(b.records, []);
  assert.deepEqual(a.codes(), ['JS_EXCEPTION']);
  assert.equal(a.records[0].bundleId, bundleId);
  assert.deepEqual(a.records[0].frames, [{line: 42, column: 0}]);
  assert.equal(a.records[0].fatal, true);
});

test('console logging delegates once, ignores getters, limits storms and preserves later failures', () => {
  const a = fixture();
  a.connect();
  a.connect();
  const obj = {get stack() { return assert.fail(); }};
  assert.equal(a.global.console.error(obj, secret), 7);
  a.global.console.warn(secret);
  a.global.console.log(secret);
  assert.deepEqual(a.calls, [[obj, secret], [secret], [secret]]);
  assert.deepEqual(a.codes(), ['CONSOLE_ERROR', 'CONSOLE_WARNING', 'CONSOLE_LOG']);
  for (let i = 0; i < 1000; i++) a.global.console.log(secret);
  assert.ok(a.records.length < 50);
  a.listener({isComponentError: true, message: secret, stack: [frame]});
  assert.equal(a.records.at(-1).code, 'REACT_ERROR');
  assert.equal(a.records.at(-1).dropped, undefined);
});

test('JS and native exception pipelines distinguish warnings and rejections from console echoes', () => {
  const a = fixture();
  a.connect();
  a.diag.report({message: 'Uncaught (in promise, id: 2) ' + secret, stack: [frame]}, false);
  a.global.console.error(secret);
  a.diag.reported();
  a.listener({message: 'Error: Uncaught (in promise, id: 3) ' + secret});
  a.global.console.error('Each child in a list should have a unique "key" prop.');
  a.listener({stack: [{methodName: 'showCompileError'}]});
  assert.deepEqual(a.codes(), ['JS_REJECTION', 'JS_REJECTION', 'REACT_WARNING']);
  assert.equal(a.calls.length, 2);
});

test('a refresh confirms only a clean commit during actual application of the same revision', () => {
  const a = fixture();
  a.connect();
  const root = { current: {child: {}, subtreeFlags: 0} };
  const commit = () => a.diag.commit(root, false, 10);
  const update = {revisionId: 'abcdef0123456789', added: [], modified: [{}]};
  commit();
  a.diag.hmrError();
  commit();
  a.diag.beginUpdate();
  a.diag.applied(update);
  commit();
  a.diag.beginRefresh();
  root.current.subtreeFlags = 128;
  commit();
  a.diag.endRefresh(true);
  assert.deepEqual(a.codes(), ['REACT_COMMIT', 'HMR_ERROR', 'HMR_APPLIED']);
  root.current.subtreeFlags = 0;
  for (const ok of [false, true]) {
    a.diag.beginUpdate();
    a.diag.applied(update);
    a.diag.beginRefresh();
    commit();
    if (!ok) a.listener({isComponentError: true, stack: [frame]});
    a.diag.endRefresh(true);
  }
  assert.deepEqual(a.codes().slice(3), ['HMR_APPLIED', 'REACT_ERROR', 'HMR_APPLIED', 'REACT_COMMIT']);
  assert.equal(a.records.at(-1).revisionId, update.revisionId);
  const item = a.diag.module({module: [3, secret], sourceURL: 'http://127.0.0.1:8081/a.bundle'}, update.revisionId);
  const url = 'http://127.0.0.1:8081/a.bundle';
  const body = '//# sourceURL=original\n__d();\n//# sourceMappingURL=a.map\n';
  const metro = a.diag.module({module: [3, body + '//# sourceURL=' + url + '\n'], sourceURL: url}, update.revisionId);
  assert.deepEqual(metro.module, [3, body + '//# sourceURL=' + item.sourceURL + '\n']);
  a.listener({stack: [{...frame, file: item.sourceURL}, frame]});
  assert.equal(a.records.at(-1).bundleId, update.revisionId + '00000003');
  assert.equal(a.records.at(-1).frames.length, 1);
});

test('early overflow is counted, foreign frames omitted and missing legacy bridge remains silent', () => {
  const a = fixture();
  for (let i = 0; i < 40; i++) a.listener({stack: [{...frame, file: 'file:///' + secret}]});
  a.connect();
  assert.equal(a.codes().length, 32);
  assert.equal(a.records[0].dropped, 8);
  assert.ok(!a.records[0].frames);
  const b = fixture();
  const original = b.global.console.warn;
  b.diag.connect({});
  assert.equal(b.global.console.warn, original);
  b.listener({isFatal: true});
  assert.deepEqual(b.records, []);
});

test('console.log rate limit reports lost logs separately without starving errors', t => {
  let ms = 1000;
  t.mock.method(Date, 'now', () => ms);
  const a = fixture();
  a.connect();
  for (let i = 0; i < 42; i++) a.global.console.log(secret);
  a.global.console.error(secret);
  assert.equal(a.records.length, 13);
  assert.equal(a.records.at(-1).code, 'CONSOLE_ERROR');
  assert.equal(a.records.at(-1).dropped, undefined);
  ms += 1001;
  a.global.console.log(secret);
  assert.equal(a.records.at(-1).logDropped, 30);
  assert.equal(a.codes().at(-1), 'CONSOLE_LOG');
  assert.equal(a.records.at(-1).dropped, undefined);
});

test('promise tracking preserves a rejection origin without copying a reason or reading getters', () => {
  const a = fixture();
  a.connect();
  let reads = 0;
  a.diag.beginRejection({get stack() { reads++; return secret; }});
  a.listener({message: secret});
  a.diag.endRejection();
  a.diag.beginRejection({stack: secret + '\n    at f (' + frame.file + ':12:3)'});
  a.listener({message: secret, stack: [frame]});
  a.diag.endRejection();
  assert.equal(reads, 0);
  assert.deepEqual(a.codes(), ['JS_REJECTION', 'JS_REJECTION']);
  assert.deepEqual(a.records[1].frames, [{line: 12, column: 2}]);
});

test('an unrelated refresh cannot clear a retained error boundary after DidCapture is reset', () => {
  const a = fixture();
  a.connect();
  const boundary = {};
  a.diag.boundary(boundary);
  a.listener({isComponentError: true});
  for (const stateNode of [boundary, {}]) {
    a.diag.beginUpdate();
    a.diag.applied({revisionId: 'abcdef0123456789', added: [], modified: [{}]});
    a.diag.beginRefresh();
    a.diag.commit({current: {child: {stateNode}}}, false, 1);
    a.diag.endRefresh(true);
  }
  assert.deepEqual(a.codes(), ['REACT_ERROR', 'HMR_APPLIED', 'HMR_APPLIED', 'REACT_COMMIT']);
});

test('framework frames cannot hide an updated caller behind the main bundle', () => {
  const a = fixture();
  a.connect();
  const id = 'abcdef012345678900000005';
  const updated = { file: 'http://127.0.0.1:8081/App.bundle#rnbox=' + id, lineNumber: 18, column: 4 };
  for (const isComponentError of [true, false]) {
    a.listener({isComponentError, stack: [...Array(10).fill(frame), updated, frame]});
    assert.equal(a.records.at(-1).bundleId, id);
    assert.deepEqual(a.records.at(-1).frames, [{line: 18, column: 4}]);
  }
});

test('console observers retain the caller after refresh without forwarding wrapper frames', () => {
  const a = fixture();
  a.connect();
  const id = 'abcdef012345678900000005';
  const previous = Error.prepareStackTrace;
  try {
    Error.prepareStackTrace = () => ['Error', ...Array(4).fill('    at wrapper (' + frame.file + ':1:1)'),
      '    at caller (http://127.0.0.1:8081/App.bundle#rnbox=' + id + ':18:5)'].join('\n');
    a.global.console.warn(secret);
    a.global.console.error(secret);
    a.global.console.error('Warning: ' + secret);
  } finally {
    Error.prepareStackTrace = previous;
  }
  assert.deepEqual(a.codes(), ['CONSOLE_WARNING', 'CONSOLE_ERROR', 'REACT_WARNING']);
  for (const record of a.records) {
    assert.equal(record.bundleId, id);
    assert.deepEqual(record.frames, [{line: 18, column: 4}]);
  }
});
