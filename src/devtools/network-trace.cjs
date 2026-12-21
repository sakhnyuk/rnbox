'use strict';

// Serialized into setup-env. No module-level runtime, peer or attempt state.
// Native scopes have an immutable deadline and an independently expiring lease.
module.exports = function nativeChannel(bridge, api, now, materialize, env) {
  const control = bridge.traceCommand;
  const forward = bridge.traceForward;
  const android = env?.platform === 'android';
  const reserve = bridge.traceOpen;
  const confirm = bridge.traceConfirm;
  const attemptMethods = () => typeof reserve === 'function' && bridge.traceOpen === reserve &&
    typeof confirm === 'function' && bridge.traceConfirm === confirm;
  let session;
  function send(command) {
    try {
      if (bridge.traceABI !== 1 || control !== bridge.traceCommand) return;
      const result = Reflect.apply(control, bridge, [JSON.stringify(command)]);
      if (typeof result === 'string' && result.length <= 262144) return JSON.parse(result);
    } catch { /* Refuse observation without touching the app operation. */ }
  }
  function active(s) {
    return s && session === s && now() < s.lease && now() < s.until &&
      bridge.traceCommand === control && bridge.traceABI === 1 && (!s.transport || attemptMethods());
  }
  function close() {
    const s = session;
    session = undefined;
    if (s) s.permits.clear();
    if (s) send({ op: 'close', ...s.key });
  }
  function activate(scope, extensions, until) {
    const start = now(), remainingMs = Math.floor(until - start);
    if (session || !Number.isSafeInteger(remainingMs) || remainingMs < 1 || remainingMs > 300000 || typeof control !== 'function') return false;
    const press = extensions.includes('correlation');
    let binding = false, bound = false, invalid = false;
    const s = { until, transport: extensions.includes('transport'), permits: new Map(), last: 0, lease: Math.min(until, start + 2000) };
    // Only the synchronous JSI installer can receive the private callback.
    // Never publish materialize, the WeakMap or an operation that returns a handle.
    function bindTrace(install) {
      if (!binding || bound || typeof install !== 'function' || arguments.length !== 1) {
        invalid = true;
        return false;
      }
      binding = false;
      install((payload, nonce) => {
        try { if (active(s)) materialize(payload, nonce); } catch {}
      });
      return bound = true;
    }
    let response;
    try {
      if (press) {
        if ('bindTrace' in api || bridge.tracePress !== true) return false;
        Object.defineProperty(api, 'bindTrace', { configurable: true, value: bindTrace });
        binding = true;
      }
      response = send({ op: 'activate', ...scope, extensions, remainingMs });
    } catch { return false; }
    finally {
      binding = false;
      if (Object.getOwnPropertyDescriptor(api, 'bindTrace')?.value === bindTrace) delete api.bindTrace;
    }
    if (!response || Object.keys(response).length !== 1 || typeof response.epoch !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(response.epoch)) return false;
    s.key = { ...scope, epoch: response.epoch };
    session = s;
    if (invalid || press !== bound || !active(s)) { close(); return false; }
    return true;
  }
  function renew() {
    const s = session, start = now();
    if (!active(s)) return false;
    const remainingMs = Math.floor(s.until - start);
    if (remainingMs < 1 || send({ op: 'renew', ...s.key, remainingMs }) !== true || !active(s)) return false;
    s.lease = Math.min(s.until, start + 2000);
    return true;
  }
  function allowed(s, value) {
    return active(s) && s.transport && value && value.epoch === s.key.epoch &&
      value.captureId === s.key.captureId && value.generation === s.key.generation &&
      Number.isSafeInteger(value.attempt) && value.attempt > 0;
  }
  function signal(op, value) {
    const s = session;
    if (!allowed(s, value)) return false;
    const { attempt, routeIndex, remainingMs, rid } = value;
    if (op === 'open') {
      if (attempt <= s.last || s.permits.size >= 32 ||
          !Number.isInteger(routeIndex) || routeIndex < 0 || routeIndex >= 32 ||
          !Number.isInteger(remainingMs) || remainingMs < 1 || remainingMs > 300000) return false;
      s.last = attempt;
      const open = { ...s.key, attempt, routeIndex, remainingMs };
      const deadline = Math.min(s.until, now() + remainingMs);
      try {
        if (Reflect.apply(reserve, bridge, [s.key.captureId, s.key.generation, s.key.epoch, attempt,
          routeIndex, remainingMs]) !== true || !active(s) || now() >= deadline) return false;
      } catch { return false; }
      s.permits.set(attempt, { open, deadline });
      return true;
    }
    const p = s.permits.get(attempt);
    if (!p) return false;
    if (op === 'revoke') {
      s.permits.delete(attempt);
      return send({ op, value: { ...s.key, attempt } }) === true;
    }
    if (op !== 'confirm' || p.confirmed || now() >= p.deadline ||
        !Number.isSafeInteger(rid) || rid < 0) return false;
    p.confirmed = true;
    // Android queues confirmation behind forward. iOS accepts it on the
    // calling thread. Only a matching terminal result proves attribution.
    try {
      const accepted = Reflect.apply(confirm, bridge, [s.key.captureId, s.key.generation, s.key.epoch, attempt, rid]);
      return (android || accepted === true) && !!active(s) && now() < p.deadline;
    } catch { return false; }
  }
  function drain(limit = 32) {
    const s = session;
    if (!active(s) || !s.transport || !s.permits.size) return [];
    const result = send({ op: 'drain', ...s.key, limit });
    return active(s) && Array.isArray(result) && result.length <= limit ? result : [];
  }
  function transfer(open) {
    const s = session;
    if (!allowed(s, open) || typeof forward !== 'function' || bridge.traceForward !== forward) return;
    const p = s.permits.get(open.attempt);
    if (!p || p.selected || p.confirmed || now() >= p.deadline ||
        p.open.routeIndex !== open.routeIndex || p.open.remainingMs !== open.remainingMs) return;
    const permit = JSON.stringify(p.open);
    p.selected = true;
    return (...args) => {
      if (p.sent || !active(s) || s.permits.get(p.open.attempt) !== p || p.confirmed ||
          now() >= p.deadline || bridge.traceForward !== forward) return false;
      p.sent = true;
      // Ownership passes here. Ignore the void result and never retry on exception.
      Reflect.apply(forward, bridge, [permit, ...args]);
      return true;
    };
  }
  const epoch = () => active(session) ? session.key.epoch : undefined;
  if (!env) return { activate, close, renew, signal, drain, transfer, epoch };

  const { global, profile, validator, correlation, verified } = env;
  const measures = bridge.traceMeasures?.slice?.();
  let live, timer;
  function readiness() {
    const result = {};
    for (const k of validator.names) {
      if (!profile.routes.some(rule => rule.extensions?.includes(k))) continue;
      const ready = bridge.traceABI === 1 && typeof control === 'function' && bridge.traceCommand === control && verified([k]);
      result[k] = { ready:false, reason:'unsupported' };
      if (!ready) continue;
      if (k === 'correlation' && correlation && bridge.tracePress === true) {
        result[k] = { ready:true, sources:['fabric','xhr','react'], measures:['press','handler','send','loadend','commit'] };
      }
      if (k === 'transport' && attemptMethods() && (!android || (typeof forward === 'function' && bridge.traceForward === forward)) &&
          Array.isArray(measures) && measures.length && measures.length <= 16 && measures.every(validator.supported) &&
          new Set(measures).size === measures.length && JSON.stringify(measures) === JSON.stringify(bridge.traceMeasures)) {
        result[k] = { ready:true, sources:[validator.source], measures:measures.slice() };
      }
    }
    return result;
  }
  const current = () => !!live && epoch() === live.epoch && verified(live.extensions);
  function release(p) {
    if (!p || live?.pending.get(p.id) !== p) return;
    live.pending.delete(p.id);
    live.keys.delete(p.key);
    live.bytes -= p.bytes;
    p.result = undefined;
    signal('revoke',p.permit);
  }
  function cancel(key) {
    if (!live) return;
    release(live.keys.get(key));
    live.evidence.delete(key);
  }
  function graph(record, evidence) {
    record.sections.correlation = correlation.graph(record.row, evidence.handler, evidence.action,
      evidence.response);
  }
  function project(record) {
    const { row, sections, window } = record;
    const nodes = sections.correlation.nodes;
    const handler = nodes.find(n => n.kind === 'handler')?.ms;
    const action = nodes.find(n => n.kind === 'action');
    return correlation.graph(row,handler,action,true,window);
  }
  function publish(key, action) {
    if (!current()) return;
    const row = live.history.find(key), e = live.evidence.get(key);
    if (!e || !row || e.handler === undefined) return;
    e.action = action;
    graph(row,e);
    live.history.save(row,{});
  }
  const denied = () => ({ state:'denied', reason:'policy', dropped:0 });
  function finalize(p, section) {
    const record = live.history.find(p.key);
    release(p);
    if (!record) return;
    if (!section.transactions) {
      const e = live.evidence.get(record.key);
      if (e) e.root = e.window = undefined;
    }
    record.sections.transport = section;
    const e = live.evidence.get(record.key);
    if (e && section.transactions && record.row.state === 'done') {
      e.response = true;
      record.window = e.window;
      graph(record,e);
    }
    live.history.save(record,{});
  }
  function stop() {
    if (!live) return;
    global.clearTimeout(timer);
    const prior = live;
    live = undefined;
    if (correlation) correlation.reset();
    close();
    for (const p of prior.pending.values()) {
      p.result = undefined;
      const record = prior.history.find(p.key);
      if (record) {
        record.sections.transport = { state:'interrupted',reason:'interrupted',dropped:0 };
        prior.history.save(record,{});
      }
    }
    prior.pending.clear();
    prior.evidence.clear();
  }
  function poll(limit = 32) {
    if (!live) return;
    if (!current()) return stop();
    let waiting = false;
    for (const p of live.pending.values()) {
      if (now() >= p.until || p.invalid) finalize(p,denied());
      else if (p.ended && !p.result) waiting = true;
    }
    live.collectible = false;
    if (!waiting) return;
    const values = drain(limit);
    if (!current()) return stop();
    // A full batch may have left other completed attempts on the native side.
    live.collectible = values.length === limit;
    for (const v of values) {
      if (!allowed(session,v)) continue;
      const p = live.pending.get(v.attempt);
      if (!p) continue;
      const record = live.history.find(p.key);
      if (!record || p.result || !validator.exact(v,['captureId','generation','epoch','attempt','rid','section']) ||
          p.rid === undefined || p.rid !== v.rid || !validator.transport(v.section,record.rule,record.row) ||
          !v.section.transactions) { p.invalid = true; continue; }
      const bytes = env.bytes(JSON.stringify(v));
      if (live.bytes + bytes > 262144) { p.invalid = true; continue; }
      live.bytes += bytes;
      // Both native implementations consume a returned permit. Do not
      // synchronously revoke it a second time when the row is published.
      session.permits.delete(v.attempt);
      p.bytes = bytes;
      p.result = v.section;
    }
    for (const p of live.pending.values()) {
      if (p.invalid || now() >= p.until) finalize(p,denied());
      else if (p.ended && p.result) finalize(p,p.result);
    }
  }
  function start(scope, extensions, until, history) {
    if (!extensions) return true;
    const ready = readiness();
    if (!extensions.every(k => ready[k]?.ready) || !activate(scope,extensions,until)) return false;
    const s = live = { scope, extensions, history, until, epoch:epoch(), pending:new Map(), keys:new Map(),
      xhr:new WeakMap(), callbacks:new WeakMap(), seen:new Set(), evidence:new Map(), serial:0, bytes:0 };
    if (extensions.includes('correlation')) correlation.start(current,publish);
    function tick() {
      if (live !== s) return;
      try {
        if (!current() || !renew()) return stop();
        if (correlation) correlation.expire();
        poll();
        if (live === s) timer = global.setTimeout(tick,750);
      } catch { stop(); }
    }
    timer = global.setTimeout(tick,750);
    return true;
  }
  function observeSend(xhr,key,routeIndex,rule,row,sections) {
    if (!rule?.extensions || row.request.state === 'denied' || !current()) return;
    const selected = k => live.extensions.includes(k) && rule.extensions.includes(k);
    // A burst can fill the window between timer ticks. Reclaim only
    // a quarter of the window per send. An empty drain waits for another
    // completion or timer tick before retrying.
    if (selected('transport') && live.pending.size >= 32 && live.collectible) {
      const prior = live;
      poll(8);
      if (live !== prior || !current()) return;
    }
    if (selected('correlation')) {
      const e = { handler:correlation.sent(key) };
      live.evidence.set(key,e);
      graph({ row, sections },e);
    }
    if (!selected('transport')) return;
    sections.transport = denied();
    const remainingMs = Math.floor(live.until - now());
    if (remainingMs < 1 || live.pending.size >= 32) return;
    const id = ++live.serial;
    const permit = { ...live.scope, epoch:live.epoch, attempt:id, routeIndex, remainingMs };
    if (!signal('open', permit)) return;
    const p = { id, key, permit, until:live.until, bytes:0 };
    const e = live.evidence.get(key);
    if (e) {
      e.window = { commits:[],dropped:0 };
      e.root = correlation.root();
    }
    live.pending.set(id,p);
    live.keys.set(key,p);
    live.xhr.set(xhr,p);
    sections.transport = { state:'pending', dropped:0 };
  }
  const pending = p => p && current() && live.pending.get(p.id) === p && !p.invalid && now() < p.until;
  function begin(xhr) {
    const p = live?.xhr.get(xhr);
    if (!pending(p) || p.token) return;
    return p.token = {};
  }
  function callback(xhr,token,original) {
    const p = live?.xhr.get(xhr);
    if (!token || !pending(p) || p.token !== token || p.bound) return original;
    p.bound = true;
    function wrapped(...args) {
      try {
        const rid = args[0];
        if (pending(p) && live.xhr.get(xhr) === p) {
          if (p.rid !== undefined || !Number.isSafeInteger(rid) || rid < 0 || live.seen.has(rid) ||
              live.seen.size >= 4096 || (android && p.forwarded !== rid)) {
            p.invalid = true;
            for (const other of live.pending.values()) if (other.rid === rid) other.invalid = true;
          } else {
            live.seen.add(rid);
            const { captureId,generation,epoch,attempt } = p.permit;
            if (signal('confirm',{ captureId,generation,epoch,attempt,rid })) p.rid = rid;
            else p.invalid = true;
          }
        }
      } catch { p.invalid = true; }
      return Reflect.apply(original,this,args);
    }
    live.callbacks.set(wrapped,p);
    return wrapped;
  }
  function select(callback,rid) {
    const p = live?.callbacks.get(callback);
    if (!android || !pending(p) || p.forwarded !== undefined || !Number.isSafeInteger(rid) ||
        rid < 0 || live.seen.has(rid)) return;
    const selected = transfer(p.permit);
    if (!selected) return;
    p.forwarded = rid;
    return selected;
  }
  function complete(xhr,rid) {
    const p = live?.xhr.get(xhr);
    if (!pending(p)) return;
    if (p.rid !== rid || rid === undefined || p.completed) p.invalid = true;
    else p.completed = true;
    p.until = Math.min(p.until,now()+3000);
  }
  function finish(key,record,end) {
    const p = live?.keys.get(key);
    if (!p) {
      if (record.sections.transport && end.response.state === 'denied') record.sections.transport = denied();
      return;
    }
    if (!pending(p) || !p.completed || end.state !== 'done' || end.response.state === 'denied') {
      record.sections.transport = denied();
      const e = live.evidence.get(key);
      if (e) e.root = e.window = undefined;
      return release(p);
    }
    if (end.response.state === 'pending') return;
    p.ended = true;
    if (!p.result) live.collectible = true;
    if (p.result) {
      record.sections.transport = p.result;
      const e = live.evidence.get(key);
      if (e) {
        e.response = true;
        record.window = e.window;
        graph({ row:{ ...record.row,...end }, sections:record.sections },e);
      }
      release(p);
    }
  }
  function commit(root,summary) {
    if (!live?.evidence.size || !current()) return;
    const observed = correlation.root();
    for (const [key,e] of live.evidence) {
      if (!e.root) continue;
      if (observed !== e.root || !e.root.current.child) { e.root = undefined; continue; }
      if (e.root !== root) continue;
      const record = live.history.find(key);
      if (!record || summary.ms < record.row.ms) continue;
      const after = record.row.durationMs !== undefined;
      if (after && summary.ms > record.row.ms + record.row.durationMs + 3000) {
        e.root = undefined;
        continue;
      }
      // Keep a rolling sample on both sides of completion. The per-commit
      // work is bounded and never serializes a body or writes a history row.
      const { commits } = e.window;
      if (commits.length === 28) {
        const i = after && commits[14].after ? commits.findIndex(c => c.after) : 0;
        commits.splice(i,1);
        e.window.dropped++;
      }
      commits.push({ seq:summary.seq,ms:summary.ms,after });
    }
  }
  function press(ticket,ref) {
    if (!current() || !live.extensions.includes('correlation') || ticket.captureId !== live.scope.captureId ||
        ticket.generation !== live.scope.generation) return;
    const t = correlation.arm(ticket,ref.tag,live.until);
    if (!t) return;
    if (t.ordinary) return { value:'', settle:() => false };
    // Reserve synchronously so time waiting for execute on a native queue
    // counts against the same one-use ticket as UI delivery.
    const remainingMs = Math.floor(t.until - now());
    const value = { ...live.scope, epoch:live.epoch, nonce:t.nonce, remainingMs };
    if (remainingMs < 1 || send({ op:'arm', value }) !== true || !current() || now() >= t.until) {
      correlation.settle(t, false);
      return;
    }
    return { value:JSON.stringify(value), settle:accepted => correlation.settle(t,accepted) };
  }
  return { readiness,start,stop,cancel,poll,project,send:observeSend,finish,commit,press,begin,callback,forward:select,complete };
};
