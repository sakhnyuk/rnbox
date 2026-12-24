import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';

const load = createRequire(import.meta.url);
const create = load(resolve('src/devtools/network-history.cjs'));
function history() {
  const cancelled: number[] = [];
  const h = create(Buffer.byteLength, (id: number) => cancelled.push(id), (code: string) => { throw Error(code); });
  return { h, cancelled };
}

test('snapshot losses count only evicted starts within the requested interval', () => {
  const { h, cancelled } = history();
  for (let key = 1; key <= 115; ++key) {
    h.add(key, {state:'pending', source:'xhr'}, {});
    h.save(h.find(key), {state:'done'});
  }
  assert.equal(cancelled.length, 15);
  const page = (after: number, through: number) => h.page({mode:'snapshot', after, through, limit:2});
  assert.equal(page(0, 230).lost, 15);
  assert.equal(page(1, 230).lost, 14);
  assert.equal(page(10, 14).lost, 2);
  assert.equal(page(28, 30).lost, 1);
  assert.equal(page(29, 31).lost, 0);
  assert.equal(page(29, 31).rows.length, 1);
});

test('draft and history byte pressure evicts old data and makes late saves ineffective', () => {
  const { h, cancelled } = history();
  for (let key = 0; key <= 100; key++) h.reserve(key, [{name:'x-zone', value:'north'}]);
  assert.equal(h.take(0), undefined);
  assert.equal(h.loss(), 1);
  h.add(101, {source:'fetch', state:'pending'}, {response:{state:'pending'}});
  const stale = h.find(101);
  const data = 'x'.repeat(64 * 1024);
  for (let key = 102; key < 140; key++) h.add(key, {source:'xhr', state:'done'}, {data});
  assert.equal(h.take(100), undefined);
  assert.equal(h.find(101), undefined);
  assert.equal(cancelled[0], 101);
  assert(h.find(139));
  const head = () => h.page({mode:'head', after:0});
  const before = head();
  h.save(stale, {state:'done'});
  assert.deepEqual(head(), before);
  assert.equal(before.evicted, cancelled.length);
  assert.equal(before.dropped, 101);
  assert.throws(() => h.page({mode:'changes', after:before.through + 1}), /STALE_CURSOR/);
});
