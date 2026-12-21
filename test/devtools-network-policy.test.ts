import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const load = createRequire(join(process.cwd(), 'src/devtools/metro.cjs'));
const factory = load('./network-policy.cjs');
const { bytes, sensitive, pointer, match, project } = factory();
const origin = 'http://127.0.0.1:4317';

test('policy runs as a standalone Metro factory and counts serialized UTF-8, including unpaired surrogates', () => {
  const local = runInNewContext('(' + factory + ')()');
  for (const s of ['', 'x', 'éø', '☀', '📦\ud800', '\udc00\ud800', '\ud800😀', '"\r\n\\']) {
    for (const value of [s, JSON.stringify({ s })]) {
      assert.equal(local.bytes(value), Buffer.byteLength(value));
      assert.equal(bytes(value), Buffer.byteLength(value));
    }
  }
});

test('match uses the full allowed origin and segments without URL normalization or coercion', () => {
  const route = (s: unknown) => match(s, origin, ['tasks', null], ['q']);
  const url = origin + '/tasks/101';
  assert.deepEqual(match(url, origin, ['tasks', '101'], []), []);
  assert.deepEqual(match(origin + '/', origin, [], []), []);
  assert.equal(match(url, origin, ['tasks', '10'], []), undefined);
  assert.deepEqual(route(origin + '/tasks/PRIVATE?q=one+two&q=%C3%A9&x=PRIVATE&q='), [['q', 'one two'], ['q', 'é'], ['q', '']]);
  for (const invalid of [
    null, { toString() { assert.fail(); } }, undefined, '', '//127.0.0.1:4317/tasks/101', '/tasks/101',
    'http://PRIVATE@127.0.0.1:4317/tasks/101', 'http://127.0.0.1:4317@evil.test/tasks/101',
    'http://127.0.0.1:43170/tasks/101', 'http://127.0.0.1:4317.evil.test/tasks/101',
    'http://127.0.0.1:4317\\@evil.test/tasks/101', 'https://127.0.0.1:4317/tasks/101',
    ...['', '.', '..', '101/', '/101', '101#PRIVATE', '101\n', '1\\01', '10;1', '%2f', '%2E.', '%252f',
      '%31%30%31', '%00', '%C0%AF', '101?q=%', '101?q=%ff', '101?q=%00', '101?%71=PRIVATE', '101?q=%252f',
    ].map(s => origin + '/tasks/' + s),
  ]) assert.equal(route(invalid), undefined);
});

test('sensitive keys cannot be allowed by configuration, including escaped pointer segments', () => {
  for (const key of ['pAssWord', 'Authorization', 'SET-cookie', 'x-API_Key', 'clientSecret', 'access_token',
    '__proto__', 'prototype', 'constructor', 'toJSON', 'proxy-authorization', 'Cookie', 'refreshToken']) {
    assert.equal(sensitive(key), true, key);
    assert.equal(pointer('/items/0/' + key), undefined);
    assert.deepEqual(match(origin + '/?'+ key + '=PRIVATE', origin, [], [key]), []);
  }
  for (const invalid of ['value', '/a~', '/a~2', '/a~1token', '/a\u0000', '/a%2ftoken']) {
    assert.equal(pointer(invalid), undefined);
  }
  assert.deepEqual(pointer('/a~1b/~0/0'), ['a/b', '~', '0']);
});

test('projection creates new scalar entries only for own JSON fields at authorized paths', () => {
  const allowed = ['/a~1b/~0/0', '/important', '/id', '/error', '/missing', '/list/01', '/list/length', '/obj', '/toString'];
  const raw = '{"a/b":{"~":[false,"PRIVATE"]},"important":"false","id":0,"error":null,"PRIVATE":"PRIVATE",' +
    '"list":[0,"PRIVATE"],"obj":{"PRIVATE":true},"__proto__":{"missing":"PRIVATE"},"toJSON":"PRIVATE"}';
  assert.deepEqual(project(raw, allowed), [['/a~1b/~0/0', false], ['/important', 'false'], ['/id', 0], ['/error', null]]);
  assert.equal(project('{"id":1e400}', ['/id']), undefined);
  assert.equal(project('{"title":"PRIVATE"}', ['/title', '/token']), undefined);
  assert.equal(project({ get id() { return assert.fail(); }, toJSON() { assert.fail(); } }, ['/id']), undefined);
  assert.equal(project('{"id":"PRIVATE"', ['/id']), undefined);
  assert.equal(project('['.repeat(20000) + ']'.repeat(20000), ['/0']), undefined);
  assert.equal(project('[' + '0,'.repeat(5000) + '1]', ['/0']), undefined);
  assert.equal(project(JSON.stringify({id: 'A'.repeat(65536)}), ['/id']), undefined);
});

test('an unescaped query separator must never fold secret parameters into an allowed value', () => {
  const route = (query: string) => match('https://allowed.test/profile?' + query, 'https://allowed.test', ['profile'], ['q']);
  for (const query of ['q=public;token=PRIVATE', 'other=x;token=PRIVATE&q=public', 'q=a&q=b;cookie=PRIVATE', ';q=private']) {
    assert.equal(route(query), undefined);
  }
  assert.deepEqual(route('q=one%3Btwo&token=PRIVATE'), [['q', 'one;two']]);
});

test('long JSON strings preserve UTF-8 and structural budgets around escaped delimiters', () => {
  for (const pad of ['x'.repeat(32768), 'é'.repeat(4096), '📦'.repeat(1024),
    ('"}],{[' + '\\' + '"').repeat(2048), '\\'.repeat(6000)]) {
    const input = JSON.stringify({ pad, id: 101 });
    assert.equal(bytes(input), Buffer.byteLength(input));
    assert.deepEqual(project(input, ['/id']), [['/id', 101]]);
    assert.equal(project('['.repeat(16) + input + ']'.repeat(16), ['/id']), undefined);
    assert.equal(project('{"pad":' + JSON.stringify(pad) + ',"items":[' + '1,'.repeat(1024) + '0]}', ['/id']), undefined);
    assert.equal(project(input.slice(0, -1), ['/id']), undefined);
  }
  const limit = 'x'.repeat(65535);
  assert.equal(bytes(limit + 'é'), 65537);
});
