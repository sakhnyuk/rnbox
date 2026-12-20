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

test('only an accepted pending transport permit can transfer once', () => {
  const s = stub('android'), { open, scope, confirm } = s.f;
  const a = adapter(s.bridge, s.api, s.clock, () => assert.fail());
  assert(a.activate(scope, ['correlation'], 5100));
  assert(!a.signal('open', open));
  assert(!a.transfer(open));
  assert.deepEqual(a.drain(), []);
  a.close();
  assert(a.activate(scope, ['transport'], 5100));
  assert(!a.transfer(open));
  assert(!a.signal('open', { ...open, epoch: randomUUID() }));
  assert(a.signal('open', open));
  assert(!a.signal('open', open));
  for (const patch of [{ generation: 2 }, { epoch: randomUUID() }, { routeIndex: 1 }, { attempt: 2 }])
    assert(!a.transfer({ ...open, ...patch }));
  const send = a.transfer(open);
  assert(send);
  assert(!a.transfer(open));
  send(7);
  send(7);
  assert.equal(s.calls.filter(Array.isArray).length, 1);
  assert(a.signal('confirm', confirm));
  assert(!a.signal('confirm', confirm));
  const { rid, ...key } = confirm;
  assert(a.signal('revoke', key));
  assert(!a.signal('open', open));
  assert(!a.transfer(open));
  for (const attempt of [2,3,4]) {
    const p = { ...open, attempt };
    assert(a.signal('open', p));
    const pending = a.transfer(p);
    assert(pending);
    if (attempt === 2) assert(a.signal('revoke', { ...key, attempt }));
    if (attempt === 3) { a.close(); assert(a.activate(scope, ['transport'], 5100)); }
    if (attempt === 4) s.tick(2000);
    pending(7);
    assert(!a.transfer(p));
  }
  assert.equal(s.calls.filter(Array.isArray).length, 1);
  assert(!a.renew());
});

test('a duplicate or failed binding invalidates activation and retained handles', () => {
  for (const mode of ['duplicate','throw','miss','late']) {
    const s = stub('ios');
    const original = s.bridge.traceV4;
    s.bridge.traceV4 = text => {
      if (JSON.parse(text).op !== 'activate') return original(text);
      if (mode === 'throw') s.api.bindTrace(() => { throw Error(); });
      if (mode === 'miss') return JSON.stringify({epoch: s.f.open.epoch});
      const result = original(text);
      if (mode === 'duplicate') assert.equal(s.api.bindTrace(() => {}), false);
      if (mode === 'late') s.tick(2000);
      return result;
    };
    let delivered = 0;
    const a = adapter(s.bridge, s.api, s.clock, () => delivered++);
    assert(!a.activate(s.f.scope, ['correlation'], 5100));
    assert(!('bindTrace' in s.api));
    s.receive?.({},randomUUID());
    assert.equal(delivered, 0);
  }
});
const load = createRequire(import.meta.url);
for (const os of ['android', 'ios'] as const) test('v4 closed wire and source permissions, ' + os, () => {
  const { hello, result, get, start } = traceFixture(os);
  const profile = hello.policy.networkInspector;
  const policy = load('../../src/devtools/network-policy.cjs')();
  assert(!policy.compile(profile));
  assert(policy.compile(profile, true));
  const validator = load('../../src/devtools/network-v4-wire.cjs')(os);
  const wire = load('../../src/devtools/network-wire.cjs')(policy, profile, validator);
  assert(wire.valid(start.command));
  assert(wire.valid(get.command));
  assert(wire.safe(get.command, result));
  assert(!wire.valid({ ...start.command, extensions: ['transport', 'transport'] }));
  assert(!wire.valid({ ...get.command, selection: { include: ['unknown'] } }));
  const section = result.sections.transport!;
  assert('transactions' in section);
  const transaction = section.transactions[0]!;
  const first = transaction.metrics[0]!;
  const safe = (change: object) => wire.safe(get.command, { ...result, sections: {
    transport: { ...section, transactions: [{ ...transaction, metrics: [{ ...first, ...change }] }] },
  } });
  for (const change of [{ url: 'private' }, { source: 'other' }, { endMs: -1 }, { from: 'wrong' }, { quality: 'measured' }])
    assert(!safe(change));
  assert(!wire.safe(get.command, { ...result, sections: { correlation: { ...result.sections.correlation, owner: 'hidden' } } }));
  Object.defineProperty(first, 'secret', { get() { assert.fail(); } });
  assert(!wire.safe(get.command, result));
});

function correlationModel() {
  const s = stub('ios'), { f } = s;
  const canonical = { publicInstance: { __nativeTag: 7 } };
  const root = {};
  const roots = new Set([root]);
  const matched: number[] = [];
  const c = load('../../src/devtools/network-correlation.cjs')({
    inspector: { target: () => canonical, own: Reflect.get }, roots, now: s.clock, observing: () => true,
  });
  c.start(() => true, (key: number) => matched.push(key));
  const listener = () => {};
  c.hooks.pressable(listener);
  const ticket = f.press.ticket;
  const press = () => c.arm(ticket, 7, 2000);
  const click = (fn: () => unknown, mark = true, other = false) => {
    const payload = {};
    if (mark) c.materialize(payload, ticket.nonce);
    Object.assign(payload, { target: 7, timeStamp: 0 });
    const event = { nativeEvent: payload, target: canonical.publicInstance, currentTarget: canonical.publicInstance };
    c.hooks.ingress('topClick', payload);
    c.hooks.synthetic(payload,event);
    c.hooks.enterListener(event,other ? () => {} : listener,true);
    try { return c.hooks.press(event,fn,listener); }
    finally { c.hooks.leaveListener(); c.hooks.exit(); }
  };
  return {s, c, press, click, matched, root};
}

test('press evidence requires real materialization, exact registered listener and synchronous send', async () => {
  const {s,c,press,click,matched} = correlationModel();
  const t = press();
  click(() => c.sent(1),false);
  const result = Promise.resolve().then(() => c.sent(4));
  assert.equal(click(() => { c.sent(2); c.sent(3); return result; }), result);
  assert.deepEqual(matched, []);
  c.settle(t,true);
  await result;
  assert.deepEqual(matched,[2,3]);
  assert.equal(press(),undefined);
  assert.equal(s.calls.length,0);
});

test('press cancellation, expiry, replay, wrong listener and nesting preserve application calls', () => {
  for (const mode of ['cancel','expire','wrong','nested','replay']) {
    const {s,c,press,click,matched} = correlationModel();
    const t = press();
    const failure = Error('same exception');
    assert.throws(() => click(() => {
      c.sent(1);
      if (mode === 'nested') click(() => c.sent(2),false);
      throw failure;
    }, true, mode === 'wrong'), (e: unknown) => e === failure);
    if (mode === 'expire') s.tick(1000);
    if (mode === 'replay') click(() => c.sent(3));
    c.settle(t,mode !== 'cancel');
    assert.deepEqual(matched,[]);
  }
});
