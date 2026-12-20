'use strict';

// The installer receives materialize through a private closure. Only the hooks
// below are reachable from the transformed RN call sites.
module.exports = function correlation({ inspector, roots, now, observing }) {
  const listeners = new WeakSet();
  const root = () => roots.size === 1 && roots.values().next().value;
  let live, ticket, frame, active, depth = 0;
  function reset() {
    invalidate();
    live = frame = active = undefined;
    depth = 0;
  }
  function start(current, publish) {
    reset();
    live = { current, publish, used: new Set(), objects: new WeakMap() };
  }
  function invalidate() {
    if (ticket) {
      ticket.root = ticket.canonical = undefined;
      live.objects = new WeakMap();
      ticket = undefined;
    }
  }
  function expire() { if (ticket && now() >= ticket.until) invalidate(); }
  const safe = fn => (...args) => {
    try { return fn(...args); } catch { invalidate(); }
  };
  function valid(t) {
    return !!t && ticket === t && live?.current() && observing() && now() < t.until &&
      root() === t.root && inspector.target(t.tag,t.until) === t.canonical && now() < t.until;
  }
  function arm(input, tag, until) {
    if (!live?.current() || depth || active || live.used.size >= 4096 ||
        live.used.has(input.nonce) || live.used.has(input.actionId)) return;
    live.used.add(input.nonce);
    live.used.add(input.actionId);
    invalidate();
    const ms = now();
    until = Math.min(until, ms + input.remainingMs);
    const canonical = Number.isSafeInteger(tag) && inspector.target(tag,until);
    // The authenticated ticket was consumed. A missing public instance
    // cannot suppress an otherwise ordinary native action.
    if (!canonical?.publicInstance || !root() || !observing() || now() >= until) return { ordinary:true };
    ticket = { actionId: input.actionId, nonce: input.nonce, tag, canonical, root: root(), ms, until, keys: [] };
    return ticket;
  }
  function publish(t) {
    if (!t?.accepted || !t.done || !valid(t)) return;
    invalidate();
    for (const key of t.keys) live.publish(key, { actionId: t.actionId, ms: t.ms });
    return true;
  }
  function settle(t, accepted) {
    if (!t || ticket !== t) return;
    if (!accepted || t.accepted || !valid(t)) return invalidate();
    t.accepted = true;
    return publish(t);
  }
  function materialize(payload, nonce) {
    const t = ticket;
    if (!t || t.nonce !== nonce) return;
    if (t.created || !valid(t) || Reflect.ownKeys(payload).length) return invalidate();
    t.created = true;
    live.objects.set(payload,t);
  }
  function ingress(type,payload) {
    if (!live) return;
    if (++depth !== 1 || active) return invalidate();
    if (type !== 'topClick' || !live.current()) return;
    const t = live.objects.get(payload);
    live.objects.delete(payload);
    if (t && (!valid(t) || t.entered)) return invalidate();
    if (t) t.entered = true;
    frame = { payload, t };
  }
  function synthetic(payload,event) {
    if (frame?.payload !== payload || !frame) return;
    if (frame.synthetic) return invalidate();
    frame.synthetic = event;
  }
  function enterListener(event,listener,dom) {
    if (!frame || depth !== 1) return;
    if (frame.listener || active) return invalidate();
    if ((dom ? frame.synthetic === event : !frame.synthetic) && listeners.has(listener) &&
        event.nativeEvent === frame.payload) {
      frame.listener = listener;
      frame.event = event;
    }
  }
  function leaveListener() {
    if (frame && depth === 1) frame.event = frame.listener = undefined;
  }
  function enter(event,listener,previous) {
    if (previous) return invalidate();
    if (!frame || depth !== 1 || frame.event !== event || frame.listener !== listener ||
        event.nativeEvent !== frame.payload || !event.currentTarget || event.currentTarget !== event.target ||
        !live?.current() || !observing()) return;
    const t = frame.t;
    if (t) {
      const payload = frame.payload;
      if (t.used || !valid(t) || t.canonical.publicInstance !== event.target || event.target.__nativeTag !== t.tag ||
          Reflect.ownKeys(payload).length !== 2 || inspector.own?.(payload,'target') !== t.tag ||
          !Number.isFinite(inspector.own?.(payload,'timeStamp'))) return invalidate();
      t.used = true;
    }
    active = { ms: now(), t };
  }
  const guardedEnter = safe(enter);
  function press(event,fn,listener) {
    const previous = active;
    active = undefined;
    guardedEnter(event,listener,previous);
    try { return fn(event); }
    finally { active = previous; }
  }
  function exit() {
    if (!depth || --depth) return;
    const t = frame?.t;
    frame = undefined;
    if (!t || !valid(t)) return;
    if (!t.used) return invalidate();
    t.done = true;
    publish(t);
  }
  function sent(key) {
    if (!active || !live?.current()) return;
    const t = active.t;
    if (t && t === ticket && t.keys.length < 100 && now() < t.until) t.keys.push(key);
    return active.ms;
  }

  // Reconstruct only facts with a verified origin. No response evidence is
  // inferred from the last observed URL, matching status or elapsed time.
  function graph(row, handler, action, response, window) {
    const nodes = [], edges = [], gaps = [];
    function node(kind,source,ms,extra) {
      const id = nodes.length + 1;
      nodes.push({ id, kind, source, ms, ...extra });
      return id;
    }
    function direct(from,to,basis) { edges.push({ from,to,level:'direct',basis }); }
    const a = action && node('action','press',action.ms,{ actionId: action.actionId });
    const h = handler !== undefined && node('handler','fabric',handler);
    const send = node('send','xhr',row.ms);
    if (a && h) direct(a,h,'pressTicket');
    else if (h) gaps.push({ fromKind:'action',toKind:'handler',reason:'contextLost' });
    if (h) direct(h,send,'synchronousHandler');
    else gaps.push({ fromKind:'handler',toKind:'send',reason:'missingHandler' });
    let observedThroughMs = row.ms;
    if (response) {
      const end = row.ms + row.durationMs;
      const loadend = node('loadend','xhr',end);
      direct(send,loadend,'sameXhrAttempt');
      observedThroughMs = end;
      gaps.push({ fromKind:'loadend',toKind:'dispatch',reason:'contextLost' });
      for (const { seq, ms, after } of window?.commits ?? []) {
        if (ms < row.ms || nodes.length >= 32) continue;
        const to = node('commit','react',ms,{ commitSeq:seq });
        edges.push({ from: after && ms >= end ? loadend : send, to, level:'temporal', basis:'sameClock', reason:'contextLost' });
        observedThroughMs = Math.max(ms,observedThroughMs);
      }
    } else gaps.push({ fromKind:'send',toKind:'loadend',reason:'policy' });
    const dropped = window?.dropped ?? 0;
    return { state:'partial', reason:dropped ? 'dropped' : response ? 'contextLost' : 'policy', dropped,
      clock:'jsPerformance', observedThroughMs, nodes, edges, gaps };
  }
  return { start, reset, expire, arm:safe(arm), settle:safe(settle), materialize:safe(materialize), sent, graph, root,
    hooks: { press, pressable:safe(fn => listeners.add(fn)), ingress:safe(ingress), synthetic:safe(synthetic),
      enterListener:safe(enterListener), leaveListener:safe(leaveListener), exit:safe(exit) } };
};
