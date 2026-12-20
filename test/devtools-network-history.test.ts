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
    h.add(key, null, {state:'pending'}, {});
    h.save(h.find(key), {state:'done'});
  }
  assert.equal(cancelled.length, 15);
  const page = (after: number, through: number) => h.page({mode:'snapshot', after, through, limit:2}, true);
  assert.equal(page(0, 230).lost, 15);
  assert.equal(page(1, 230).lost, 14);
  assert.equal(page(10, 14).lost, 2);
  assert.equal(page(28, 30).lost, 1);
  assert.equal(page(29, 31).lost, 0);
  assert.equal(page(29, 31).rows.length, 1);
});

test('clearing a history removes drafts and sections and makes old saves ineffective', () => {
  const { h } = history();
  for (let key = 0; key <= 100; key++) h.reserve(key, {data:'PRIVATE'});
  assert.equal(h.take(0), undefined);
  h.add(101, null, {state:'pending'}, {request:{body:[{pointer:'/x',value:'PRIVATE'}]}});
  const stale = h.find(101);
  h.clear();
  h.save(stale, {state:'done'});
  assert.equal(h.take(100), undefined);
  assert.equal(h.find(101), undefined);
  for (const mode of ['snapshot','changes']) {
    const page = h.page({mode,after:0,limit:25}, false);
    assert.deepEqual(page.rows, []);
    assert.doesNotMatch(JSON.stringify(page), /PRIVATE/);
  }
});
