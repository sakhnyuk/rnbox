import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { hello as helloSchema, nativeOpen, nativeConfirm, nativeRevoke } from '@rnbox/client/embedded';
import { traceFixture } from './emb-contract-trace-fixture.js';

const adapter = createRequire(import.meta.url)('../../src/devtools/network-trace.cjs');

// Simulates synchronous control and a JS-thread JSI registration. No app installation.
function stub(os: 'android' | 'ios') {
  const f = traceFixture(os);
  const api: Record<string, any> = {};
  const calls: any[] = [];
  let now = 100, deadline = 0, lease = 0;
  const reservation = { delay: 0, accepted: true };
  const confirmation = { fail:false };
  let receive: ((payload: object, nonce: string) => void) | undefined;
  const bridge = {
    traceOpen(captureId: string, generation: number, epoch: string, attempt: number, routeIndex: number, remainingMs: number) {
      const value = nativeOpen.parse({ captureId, generation, epoch, attempt, routeIndex, remainingMs });
      calls.push({ op:'open', value, typed:true });
      return true;
    },
    traceConfirm(captureId: string, generation: number, epoch: string, attempt: number, rid: number) {
      if (confirmation.fail) throw Error('confirmation failed');
      const value = nativeConfirm.parse({ captureId, generation, epoch, attempt, rid });
      calls.push({ op:'confirm', value, typed:true });
      return true;
    },
    traceABI: 1, tracePress: true, traceMeasures: os === 'android' ? ['waitForHeaders','bodyRead'] : ['waitForResponse','response'],
    traceForward(...args: unknown[]) { calls.push(args); },
    traceCommand(text: string) {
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
      if (q.op === 'arm') {
        now += reservation.delay;
        return JSON.stringify(reservation.accepted);
      }
      if (q.op === 'open' || q.op === 'confirm') assert.fail('attempts must not use JSON control');
      if (q.op === 'revoke') nativeRevoke.parse(q.value);
      if (q.op === 'drain') return JSON.stringify([f.complete]);
      return 'true';
    },
  };
  return { f, api, calls, bridge, reservation, confirmation, clock: () => now, tick(ms: number) { now += ms; },
    get receive() { return receive; }, get lease() { return lease; } };
}

for (const os of ['android','ios'] as const) test('private trace bridge, ' + os, () => {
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
  assert.equal(s.calls.find(q => q.op === 'confirm').typed, true);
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
  s.bridge.traceCommand=()=>{throw Error('redacted');};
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
    const original = s.bridge.traceCommand;
    s.bridge.traceCommand = text => {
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
for (const os of ['android', 'ios'] as const) test('closed wire and source permissions, ' + os, () => {
  const { hello, result, get, start } = traceFixture(os);
  const profile = hello.policy.networkInspector;
  const policy = load('../../src/devtools/network-policy.cjs')();
  assert(policy.compile(profile));
  assert(!policy.compile({ ...profile, routes: [{ ...profile.routes[0], extensions: [] }] }));
  const validator = load('../../src/devtools/network-trace-wire.cjs')(os);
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

function runtime(os: 'ios' | 'android', extensions: ('correlation' | 'transport')[] = ['transport'], lazyPress = false) {
  const s = stub(os);
  const f = traceFixture(os,extensions);
  const timers = new Map<number, Function>();
  let serial = 0, handlers: any;
  const route = f.hello.policy.networkInspector.routes[0]!;
  const url = route.origin + route.path;
  let id = s.f.confirm.rid - 1;
  const callbacks: Function[] = [];
  const native = { sendRequest() {} };
  class XHR extends EventTarget {
    readyState = 0;
    status = 200;
    responseType = 'text';
    responseURL = url;
    response = '{"id":1}';
    getResponseHeader() { return 'application/json'; }
    setRequestHeader(_k:string, _v:string) {}
    open(_m:string, _url:string) { this.readyState = 1; }
    send(_data:string) {
      const hooks = global.__RNBoxDevTools.trace;
      const token = hooks.begin(this);
      const cb = hooks.callback(this,token,() => {});
      callbacks.push(cb);
      if (os === 'android') hooks.forward(cb,id,native,native.sendRequest)?.('PATCH',url,id,[],{},'text',false,0,true);
      cb(id++);
    }
    finish(rid:number) {
      global.__RNBoxDevTools.trace.complete(this,rid);
      this.dispatchEvent(new Event('loadend'));
    }
  }
  const global: any = { XMLHttpRequest:XHR, performance:{ now:s.clock },
    __REACT_DEVTOOLS_GLOBAL_HOOK__:{ onCommitFiberRoot() {} },
    setTimeout(fn:Function) { timers.set(++serial,fn); return serial; },
    clearTimeout(n:number) { timers.delete(n); } };
  const get = (name:string) => load('../../src/devtools/' + name + '.cjs');
  const bridge = Object.assign(s.bridge, {version:5, policy:f.hello.policy, platform:os, runtime:f.hello.runtime});
  const original = bridge.traceCommand;
  const drain = { results: (_limit:number) => [{ ...s.f.complete,...f.scope }] };
  bridge.traceCommand = text => {
    const q = JSON.parse(text);
    if (q.op === 'activate') s.api.bindTrace = global.__RNBoxDevTools.bindTrace;
    if (q.op === 'drain') {
      s.calls.push(q);
      return JSON.stringify(drain.results(q.limit));
    }
    return original(text);
  };
  get('runtime')(global, get('fiber'), null, get('events'), { version:5, platform:os, policy:f.hello.policy },
    ...['policy','body','history','inspector','wire','stack','trace','trace-wire','correlation'].map(n => get('network-'+n)));
  const api = global.__RNBoxDevTools;
  api.observe();
  for (const site of ['setup','hmr','renderer','dom','synthetic','refresh','react']) api.trace.site(site);
  if (!lazyPress) api.trace.site('press');
  api.trace.site('xhr',XHR);
  api.trace.site('network', { sendRequest() {} }, native);
  api.connect(bridge,(value:any) => { handlers = value; });
  const command = (q:any) => {
    assert(handlers.wire.valid(q));
    const r = handlers.network.command(q);
    assert(handlers.wire.safe(q,r));
    return r;
  };
  const send = (xhr = new XHR(), path = url) => {
    xhr.open('PATCH',path);
    xhr.setRequestHeader('content-type','application/json');
    xhr.send('{"important":true}');
    return xhr;
  };
  const read = (rowId = 1) => command({ ...f.get.command,rowId });
  return { s, f, api, command, send, read, timers, callbacks, handlers, global, native, drain };
}

for (const os of ['android','ios'] as const) test('verified terminal updates the original row, '+os, () => {
  const {s,f,command,send,read,handlers,timers} = runtime(os);
  send();
  assert.equal(s.calls.length,0);
  command(f.start.command);
  const xhr = send();
  const before = read();
  assert.equal(before.sections.transport.state,'pending');
  s.tick(5);
  xhr.finish(s.f.confirm.rid);
  const after = read();
  assert.equal(after.row.startSeq,before.row.startSeq);
  assert(after.row.seq > before.row.seq);
  assert.deepEqual(after.sections.transport,f.transport);
  assert.equal(s.calls.filter(q => q.op === 'revoke').length,0);
  assert.equal(s.calls.filter(Array.isArray).length,os === 'android' ? 1 : 0);
  handlers.network.disconnect();
  assert.equal(timers.size,0);
});

for (const os of ['android','ios'] as const) test('a full window drains completed attempts before refusing new ones, '+os, () => {
  const {s,f,command,send,read,drain} = runtime(os);
  send(); // The first captured request uses the fixture RID.
  command(f.start.command);
  let first = 0, finished = 0;
  drain.results = limit => {
    const rows = [];
    while (first < finished && rows.length < limit) {
      rows.push({ ...s.f.complete,...f.scope, attempt:first + 1, rid:s.f.confirm.rid + first });
      first++;
    }
    return rows;
  };
  for (let n = 0; n < 54; n++) {
    const xhr = send();
    xhr.finish(s.f.confirm.rid + n);
    finished++;
  }
  assert.deepEqual(s.calls.filter(q => q.op === 'drain').map(q => q.limit),[8,8,8]);
  assert.equal(s.calls.filter(q => q.op === 'open').length,54);
  for (let n = 1; n <= 54; n++) assert.deepEqual(read(n).sections.transport,f.transport);
  assert.equal(s.calls.filter(q => q.op === 'revoke').length,0);
});

test('saturation never evicts live attempts or spins on a stalled native peer', () => {
  const {s,f,command,send,drain} = runtime('ios');
  send(); // The first captured request uses the fixture RID.
  command(f.start.command);
  drain.results = () => [];
  const active = Array.from({ length:54 }, () => send());
  assert.equal(s.calls.filter(q => q.op === 'drain').length,0);
  active[0]!.finish(s.f.confirm.rid);
  for (let n = 0; n < 22; n++) send();
  assert.equal(s.calls.filter(q => q.op === 'drain').length,1);
  assert.equal(s.calls.filter(q => q.op === 'open').length,32);
  active[1]!.finish(-1);
  assert.equal(s.calls.filter(q => q.op === 'revoke').length,1);
});

test('a capture invalidated during a capacity drain cannot issue another permit', () => {
  const {s,f,command,send,drain,api} = runtime('android');
  send(); // The first captured request uses the fixture RID.
  command(f.start.command);
  drain.results = () => { api.trace.invalidate(); return []; };
  send().finish(s.f.confirm.rid);
  for (let n = 1; n <= 33; n++) send();
  assert.equal(s.calls.filter(q => q.op === 'drain').length,1);
  assert.equal(s.calls.filter(q => q.op === 'open').length,32);
  assert.equal(s.calls.filter(q => q.op === 'close').length,1);
});

for (const proof of ['yes','no','unknown','malformed','js']) test('ticketed probe requires exact native evidence, '+proof, async () => {
  const {f,s,global,api,handlers,read,send} = runtime('ios',['correlation']);
  const {ticket} = f.press;
  const target = { __nativeTag:7 };
  const root = { current:{ child:{ tag:5, memoizedProps:{},stateNode:{ canonical:{ nativeTag:7,publicInstance:target } } } } };
  global.__REACT_DEVTOOLS_GLOBAL_HOOK__.onCommitFiberRoot(1,root);
  const frames: any[] = [];
  let calls = 0, socket:any;
  class Socket {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(raw:string) {
      assert(!raw.includes(ticket.nonce));
      frames.push(JSON.parse(raw));
    }
  }
  const listener = () => {};
  const h = api.trace;
  h.pressable(listener);
  const bridge = Object.assign(s.bridge, f.config.connection, {
    capabilities:f.hello.capabilities, installationId:f.hello.installationId,
    execute(op:string,ref:string,value:string) {
      calls++;
      assert.equal(op,'press');
      assert.equal(JSON.parse(ref).tag,7);
      const native = JSON.parse(value);
      assert.equal(native.nonce,ticket.nonce);
      assert.deepEqual(s.calls.at(-1), { op: 'arm', value: native });
      assert(!('actionId' in native));
      const payload = {};
      s.receive!(payload,native.nonce);
      Object.assign(payload,{ target:7,timeStamp:10 });
      const event = { target,currentTarget:target,nativeEvent:payload };
      h.ingress('topClick',payload);
      h.synthetic(payload,event);
      h.enterListener(event,listener,true);
      try { h.press(event,() => send(),listener); }
      finally { h.leaveListener(); h.exit(); }
      return proof === 'malformed' ? '{' : JSON.stringify({
        method:proof === 'js' ? 'js' : 'native', nativeConfirmed:proof === 'js' ? 'yes' : proof,
        handlerDelivered:'unknown', changeObserved:'unknown',
      });
    },
  });
  const binder = readFileSync('experiments/embedded/devtools.js','utf8');
  Function('module',binder + '\nreturn module.exports;')({})(handlers);
  const probe = readFileSync('experiments/embedded/probe.js','utf8');
  Function('require','globalThis','WebSocket','setTimeout','clearTimeout',probe)(
    () => ({ NativeModules:{ RNBoxDevToolsBridge:bridge }, Platform:{ OS:'ios' } }),
    global,Socket,global.setTimeout,global.clearTimeout);
  assert(!('takePress' in global.__RNBoxEmbeddedHandlers));
  const raw = async (q:unknown) => {
    const before = frames.length;
    await socket.onmessage({ data:JSON.stringify(q) });
    assert.equal(frames.length,before+1);
    return frames.at(-1);
  };
  const hello = helloSchema.parse(await raw({ version:5,serverToken:bridge.serverToken }));
  assert(hello.networkInspector?.extensions?.correlation?.ready);
  assert((await raw(f.start)).ok);
  const request = { id:randomUUID(),timeoutMs:1500,command:{ ...f.press,ref:{ ...f.press.ref,tag:7 } } };
  const reply = await raw(request);
  assert.equal(calls,1);
  if (proof === 'malformed') assert(!reply.ok);
  else {
    assert.equal(reply.result.actionId,ticket.actionId);
    assert.equal(reply.result.handlerDelivered, proof === 'yes' ? 'yes' : 'unknown');
  }
  const section = read().sections.correlation;
  assert.equal(section.nodes.some((n:any) => n.actionId === ticket.actionId),proof === 'yes');
  assert.equal(section.reason,'policy');
  assert(!section.nodes.some((n:any) => n.kind === 'loadend'));
  assert(!(await raw(request)).ok);
  assert.equal(calls,1);
  assert(!s.calls.some(q => ['open','confirm','drain'].includes(q.op)));
  handlers.network.disconnect();
});

test('A2 refuses a replacement Android send method', () => {
  const {f,s,native,command,send,read,handlers} = runtime('android');
  send();
  command(f.start.command);
  native.sendRequest = () => {};
  const xhr = send();
  xhr.finish(s.f.confirm.rid);
  assert(!s.calls.some(Array.isArray));
  assert.equal(read().sections.transport.state,'denied');
  handlers.network.disconnect();
});

for (const os of ['android','ios'] as const) test('bounded commit window preserves both sides and reports loss, '+os, () => {
  const {f,s,global,command,send,read,handlers} = runtime(os,['correlation','transport']);
  const root = { current:{ child:{} as any } };
  const commit = () => { s.tick(1); global.__REACT_DEVTOOLS_GLOBAL_HOOK__.onCommitFiberRoot(1,root); };
  commit();
  send();
  command(f.start.command);
  const xhr = send();
  for (let i=0;i<40;i++) commit();
  s.tick(1);
  xhr.finish(s.f.confirm.rid);
  commit();
  const first = read();
  const graph = first.sections.correlation;
  const commits = graph.nodes.filter((n:any) => n.kind === 'commit');
  const end = graph.nodes.find((n:any) => n.kind === 'loadend');
  assert.equal(commits.length,28);
  assert.equal(commits.filter((n:any) => n.ms > end.ms).length,1);
  assert.equal(graph.dropped,13);
  assert.equal(graph.reason,'dropped');
  for (let i=0;i<40;i++) commit();
  const next = read();
  assert.equal(next.row.seq,first.row.seq);
  assert.equal(next.sections.correlation.dropped,53);
  assert(next.sections.correlation.nodes.some((n:any) => n.kind === 'commit' && n.ms < end.ms));
  root.current.child = null;
  commit();
  root.current.child = {};
  commit();
  assert.deepEqual(read(),next);
  handlers.network.disconnect();
});

test('inactive and unauthorized requests never enter the native channel', () => {
  const {f,s,command,send,read,handlers,timers} = runtime('android');
  const {extensions,...baseline} = f.start.command as any;
  command(baseline);
  send();
  assert(!read().sections.transport);
  assert(!s.calls.length);
  handlers.network.disconnect();
  command(f.start.command);
  send(undefined,'https://unlisted.invalid/secret');
  assert(!read().sections.transport);
  assert.equal(s.calls.length,1);
  handlers.network.disconnect();
  assert.equal(timers.size,0);
});

test('ten runtimes with equal request IDs isolate confirmation, policy, expiry, stop and reset', () => {
  const peers = Array.from({length:10},() => runtime('ios'));
  const xs = peers.map(({command,send,f}) => {
    send();
    command(f.start.command);
    return send();
  });
  for (const [i,p] of peers.entries()) {
    const {f,callbacks,command,api,s} = p;
    const xhr = xs[i]!;
    if (i===0) callbacks.at(-1)!(0);
    if (i===1) xhr.responseURL = 'https://unlisted.invalid/secret';
    if (i===2) api.trace.invalidate();
    if (i===3) s.tick(2000);
    if (i===4) command({op:'networkInspector',action:'stop',...f.scope});
    if (i===5) command({op:'networkInspector',action:'clear',details:true,...f.scope});
    xhr.finish(i === 6 ? 1 : 0);
  }
  for (const [i,p] of peers.entries()) {
    if (i===5) assert.throws(() => p.read(),/STALE_REF/);
    else {
      const r = p.read();
      assert.equal(!!r.sections.transport.transactions,i>=7);
      assert(!JSON.stringify(r).includes('secret'));
    }
    p.handlers.network.disconnect();
    assert.equal(p.timers.size,0);
  }
});

test('a reused XHR cannot revive its first callback, and pending joins stay bounded', () => {
  const {f,s,command,send,read,callbacks,handlers} = runtime('ios');
  send();
  command(f.start.command);
  const xhr = send();
  send(xhr);
  callbacks[1]!(0);
  xhr.finish(0);
  assert.equal(read(1).sections.transport.state,'denied');
  assert.equal(read(2).sections.transport.state,'denied');
  for (let i=0;i<33;i++) send();
  assert.equal(s.calls.filter(q => q.op === 'open').length,34);
  assert.equal(read(35).sections.transport.state,'denied');
  handlers.network.disconnect();
});

for (const platform of ['android', 'ios'] as const) {
  test(platform + ' reserves a ticket synchronously without extending its deadline', () => {
    for (const mode of ['accepted', 'rejected', 'expired']) {
      const { f, s, command, global, handlers } = runtime(platform, ['correlation']);
      const target = { __nativeTag: 7 };
      const canonical = { nativeTag: 7, publicInstance: target };
      const root = { current: { child: { tag: 5, memoizedProps: {}, stateNode: { canonical } } } };
      global.__REACT_DEVTOOLS_GLOBAL_HOOK__.onCommitFiberRoot(1, root);
      command(f.start.command);
      const { ticket } = f.press;
      s.reservation.accepted = mode !== 'rejected';
      if (mode === 'expired') s.reservation.delay = ticket.remainingMs;
      const issue = () => handlers.network.press(ticket, { ...f.press.ref, tag: 7 });
      const entry = issue();
      assert(!issue());
      const value = { ...f.scope, epoch: s.f.open.epoch, nonce: ticket.nonce, remainingMs: ticket.remainingMs };
      assert.deepEqual(s.calls.filter(q => q.op === 'arm'), [{ op: 'arm', value }]);
      if (mode === 'accepted') assert.deepEqual(JSON.parse(entry.value), value);
      else assert.equal(entry, undefined);
      handlers.network.disconnect();
    }
  });
}

test('a valid ticket without a verifiable Fiber tag still permits the ordinary press once', () => {
  const {f,handlers,command} = runtime('ios',['correlation']);
  command(f.start.command);
  const entry = handlers.network.press(f.press.ticket,f.press.ref);
  assert.equal(entry?.value,'');
  assert(!entry.settle(true));
  assert(!handlers.network.press(f.press.ticket,f.press.ref));
  handlers.network.disconnect();
});

test('loss of the JS lease followed by a denied final URL leaves no transport evidence', () => {
  const {f,s,command,read,send,handlers} = runtime('ios');
  send();
  command(f.start.command);
  const xhr = send();
  s.tick(2000);
  assert.equal(read().sections.transport.state,'interrupted');
  xhr.responseURL = 'https://unlisted.invalid/secret';
  xhr.finish(0);
  assert.equal(read().sections.transport.state,'denied');
  handlers.network.disconnect();
});

test('replaced observer or native method blocks fresh capture and metadata does not renew', () => {
  for (const site of ['react','traceCommand','traceOpen','traceConfirm','xhr']) {
    const {f,s,command,global,handlers} = runtime('android',['correlation','transport']);
    if (site === 'react') global.__REACT_DEVTOOLS_GLOBAL_HOOK__.onCommitFiberRoot = () => {};
    if (site === 'traceCommand') s.bridge.traceCommand = () => 'false';
    if (site === 'traceOpen') s.bridge.traceOpen = () => false;
    if (site === 'traceConfirm') s.bridge.traceConfirm = () => false;
    if (site === 'xhr') global.XMLHttpRequest.prototype.send = () => {};
    assert.throws(() => command(f.start.command),/UNSUPPORTED/);
    assert.equal(s.calls.length,0);
    handlers.network.disconnect();
  }
});

test('a thrown Android transfer cannot be retried', () => {
  const s = stub('android');
  const failure = Error('same error');
  let sent = 0;
  s.bridge.traceForward = () => { sent++; throw failure; };
  const a = adapter(s.bridge,s.api,s.clock,() => {});
  assert(a.activate(s.f.scope,['transport'],5100));
  assert(a.signal('open',s.f.open));
  const selected = a.transfer(s.f.open);
  assert.throws(() => selected(),(e:unknown) => e === failure);
  assert(!selected());
  assert(!a.transfer(s.f.open));
  assert.equal(sent,1);
  a.close();
});

for (const os of ['android','ios'] as const) test('failed confirmation preserves the app callback and denies transport, '+os, () => {
  const {s,f,command,send,read} = runtime(os);
  send();
  command(f.start.command);
  s.confirmation.fail = true;
  const xhr = send();
  xhr.finish(s.f.confirm.rid);
  assert.equal(read().sections.transport.state, 'denied');
  assert.equal(s.calls.filter(q => q.op === 'confirm').length,0);
});

// Drive only the probe's existing refresh and reconnect callbacks. Capture TTL
// and the independently scheduled native lease use the runtime's fake clock.
async function lateProbe(os: 'ios' | 'android', transport = true, lazyFill = false) {
  const { f,s,global,api,handlers,send } = runtime(os,['correlation','transport'],true);
  const bridge = Object.assign(s.bridge,f.config.connection,{
    capabilities:[...f.hello.capabilities], installationId:f.hello.installationId,
    execute() { assert.fail('unannounced press ticket'); },
  });
  if (!transport) bridge.traceMeasures.length = 0;
  if (lazyFill) bridge.capabilities = bridge.capabilities.filter(k => k !== 'fill');
  const readiness = handlers.network.readiness;
  let mutate = (_:any) => {};
  handlers.network.readiness = () => {
    const value = readiness();
    mutate(value);
    return value;
  };
  const sockets: Socket[] = [];
  const timers = new Map<number,Function>();
  class Socket {
    static OPEN = 1;
    readyState = 1;
    frames: string[] = [];
    onmessage!: (e:{ data:string }) => Promise<void>;
    onclose!: () => void;
    constructor() { sockets.push(this); }
    send(text:string) { this.frames.push(text); }
    close() { this.readyState = 3; this.onclose(); }
  }
  const binder = readFileSync('experiments/embedded/devtools.js','utf8');
  Function('module',binder + '\nreturn module.exports;')({})(handlers);
  const script = readFileSync('experiments/embedded/probe.js','utf8');
  const modules = { RNBoxDevToolsBridge:bridge };
  Function('require','globalThis','WebSocket','setTimeout','clearTimeout',script)(
    () => ({ NativeModules:modules, Platform:{ OS:os } }), global, Socket,
    (fn:Function,delay:number) => {
      assert(!timers.has(delay));
      timers.set(delay,fn);
      return delay;
    }, (id:number) => timers.delete(id));
  const run = async (delay:number) => {
    assert.equal(timers.size,1);
    const fn = timers.get(delay);
    assert(fn);
    timers.delete(delay);
    await fn();
  };
  const raw = async (request:unknown) => {
    const socket = sockets.at(-1)!;
    const before = socket.frames.length;
    await socket.onmessage({data:JSON.stringify(request)});
    assert.equal(socket.frames.length,before+1);
    return JSON.parse(socket.frames.at(-1)!);
  };
  const hello = async () => helloSchema.parse(await raw({version:5,serverToken:bridge.serverToken}));
  const initial = await hello();
  assert.equal(initial.networkInspector?.extensions?.correlation?.ready,false);
  assert.equal(initial.networkInspector?.extensions?.transport?.ready,transport);
  const call = (command:unknown) => raw({id:randomUUID(),timeoutMs:2000,command});
  const details = (action:string,extra = {}) => call({ op:'networkInspector',...f.scope,action,...extra });
  const start = async () => {
    send();
    assert((await call({ ...f.start.command,extensions:transport ? ['transport'] : undefined })).ok);
    send().finish(s.f.confirm.rid);
  };
  const get = () => details('get',{rowId:1,selection:{include:['transport']}});
  return { f,s,api,global,bridge,modules,sockets,start,call,details,get,hello,
    change:(fn:(value:any) => void) => { mutate = fn; },
    gain:() => api.trace.site('press'), refresh:() => run(1500), reconnect:() => run(1000) };
}

for (const os of ['ios','android'] as const) {
  test(os + ' retains a transport ref across lazy correlation and reconnects only after clear', async () => {
    const m = await lateProbe(os);
    await m.start();
    const before = await m.get();
    assert.deepEqual(before.result.sections.transport,m.f.transport);
    m.gain();
    await m.refresh();
    assert.equal(m.sockets[0]!.readyState,1);
    await m.refresh();
    assert.deepEqual((await m.get()).result,before.result);
    assert.equal((await m.call(m.f.press)).code,'UNSUPPORTED');
    assert.equal((await m.call(m.f.get.command)).code,'UNSUPPORTED');
    assert((await m.details('stop')).ok);
    await m.refresh();
    assert.deepEqual((await m.get()).result,before.result);
    assert((await m.details('clear',{details:true})).ok);
    assert.equal((await m.call(m.f.start.command)).code,'UNSUPPORTED');
    assert(!m.s.calls.some(q => q.op === 'arm'));
    await m.refresh();
    assert.equal(m.sockets[0]!.readyState,3);
    await m.reconnect();
    assert.equal((await m.hello()).networkInspector?.extensions?.correlation?.ready,true);
    assert((await m.call(m.f.start.command)).ok);
  });
}

test('active TTL keeps the lazy source deferred until read expiry, idle gain reconnects', async () => {
  for (const idle of [true,false]) {
    const m = await lateProbe('ios');
    if (!idle) await m.start();
    m.gain();
    if (!idle) {
      m.s.tick(60000);
      await m.refresh();
      assert.equal(m.sockets[0]!.readyState,1);
      assert((await m.get()).ok);
      m.s.tick(300000);
    }
    await m.refresh();
    assert.equal(m.sockets[0]!.readyState,3);
  }
});

test('the probe closes on lost or replaced sources, capabilities and HMR even with retained details', async () => {
  for (const mode of ['loss','mixed','revert','caps','gain','measures','sources','handler','bridge','hmr','hmr-unavailable']) {
    const m = await lateProbe('ios',mode !== 'hmr-unavailable',mode === 'gain');
    await m.start();
    assert((await m.details('stop')).ok);
    if (mode === 'mixed' || mode === 'revert') m.gain();
    if (mode === 'revert') {
      await m.refresh();
      assert.equal(m.sockets[0]!.readyState,1);
      m.bridge.tracePress = false;
    }
    if (mode === 'loss' || mode === 'mixed') m.bridge.traceMeasures.length = 0;
    if (mode === 'caps') m.bridge.capabilities = m.bridge.capabilities.filter(k => k !== 'fill');
    if (mode === 'gain') m.bridge.capabilities.push('fill');
    if (mode === 'measures') m.change(v => v.transport.measures.pop());
    if (mode === 'sources') m.change(v => { v.transport.sources = ['okhttp']; });
    if (mode === 'handler') m.global.__RNBoxEmbeddedHandlers = {...m.global.__RNBoxEmbeddedHandlers};
    if (mode === 'bridge') m.modules.RNBoxDevToolsBridge = {...m.bridge};
    if (mode.startsWith('hmr')) m.api.trace.invalidate();
    await m.refresh();
    assert.equal(m.sockets[0]!.readyState,3,mode);
  }
});

test('a second real HMR change invalidates retained details even with no ready extension', async () => {
  const m = await lateProbe('ios',false);
  m.api.trace.invalidate();
  await m.refresh();
  await m.reconnect();
  await m.hello();
  await m.start();
  assert((await m.details('stop')).ok);
  await m.refresh();
  assert.equal(m.sockets[1]!.readyState,1);
  m.api.trace.invalidate();
  await m.refresh();
  assert.equal(m.sockets[1]!.readyState,3);
});
