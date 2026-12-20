import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { nativeOpen, nativeConfirm, nativeRevoke } from '@rnbox/client/embedded';
import { traceFixture } from './emb-contract-trace-fixture.js';

const adapter = createRequire(import.meta.url)('../../src/devtools/network-v4.cjs');

// Simulates synchronous control and a JS-thread JSI registration. No app installation.
function stub(os: 'android' | 'ios') {
  const f = traceFixture(os);
  const api: Record<string, any> = {};
  const calls: any[] = [];
  let now = 100, deadline = 0, lease = 0;
  let receive: ((payload: object, nonce: string) => void) | undefined;
  const bridge = {
    traceABI: 1, tracePress: true, traceMeasures: os === 'android' ? ['waitForHeaders','bodyRead'] : ['waitForResponse','response'],
    traceForward(...args: unknown[]) { calls.push(args); },
    traceV4(text: string) {
      const q = JSON.parse(text);
      calls.push(q);
      if (q.op === 'activate') {
        deadline = now + q.remainingMs;
        lease = Math.min(deadline, now + 2000);
        if (q.extensions.includes('correlation')) api.bindTrace((fn: typeof receive) => { receive = fn; });
        return JSON.stringify({ epoch: f.open.epoch });
      }
      if (q.op === 'close') { lease = 0; return 'true'; }
      if (now >= lease) return 'false';
      if (q.op === 'renew') lease = Math.min(deadline, now + 2000, now + q.remainingMs);
      if (q.op === 'open') nativeOpen.parse(q.value);
      if (q.op === 'confirm') nativeConfirm.parse(q.value);
      if (q.op === 'revoke') nativeRevoke.parse(q.value);
      if (q.op === 'drain') return JSON.stringify([f.complete]);
      return 'true';
    },
  };
  return { f, api, calls, bridge, clock: () => now, tick(ms: number) { now += ms; },
    get receive() { return receive; }, get lease() { return lease; } };
}

for (const os of ['android','ios'] as const) test('private v4 bridge, ' + os, () => {
  const s = stub(os), { f, api, bridge } = s;
  const received: object[] = [];
  const a = adapter(bridge, api, s.clock, (v: object) => received.push(v));
  assert.equal(s.calls.length, 0);
  assert(a.activate(f.scope, ['correlation','transport'], 5100));
  assert.equal(a.epoch(), f.open.epoch);
  assert.equal(api.bindTrace, undefined);
  const payload = {};
  s.receive!(payload, randomUUID());
  assert.deepEqual(received, [payload]);
  assert.deepEqual(Reflect.ownKeys(payload), []);
  assert(a.signal('open', f.open));
  assert(a.signal('confirm', f.confirm));
  assert.deepEqual(a.drain(), [f.complete]);
  const { rid, ...key } = f.confirm;
  assert(a.signal('revoke', key));
  for (let i=0; i<4; i++) { s.tick(1000); assert(a.renew()); }
  assert.equal(s.lease, 5100);
  s.tick(1000);
  assert(!a.renew());
  s.receive!({},randomUUID());
  assert.equal(received.length, 1);
  a.close();
  assert.equal(s.lease, 0);
});

test('no public callback, no lease resurrection, transport requires no JSI press hook', () => {
  const s=stub('ios');
  const a=adapter(s.bridge,s.api,s.clock,()=>assert.fail());
  assert(a.activate(s.f.scope,['transport'],10000));
  assert.equal(s.receive,undefined);
  s.tick(2001);
  assert(!a.renew());
  assert(!a.signal('confirm',s.f.confirm));
  assert.deepEqual(a.drain(),[]);
  a.close();
  s.bridge.traceV4=()=>{throw Error('redacted');};
  assert(!a.activate(s.f.scope,['correlation'],10000));
  assert.equal('bindTrace' in s.api,false);
});
