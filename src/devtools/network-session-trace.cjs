'use strict';

const createCorrelation = require('./network-correlation.cjs');
const wire = require('./network-trace-wire.cjs');
const missing = reason => ({ state: 'unavailable', reason, dropped: 0 });
const same = (a,b) => a && b && a.runtime === b.runtime && a.connectionId === b.connectionId;
const safe = fn => (...args) => { try { return fn(...args); } catch {} };

module.exports = function createTrace({ global, runtime, find, save, fail, current, changed, xhrReady }) {
  const { now } = runtime;
  const graph = createCorrelation(runtime);
  const sites = new Map(), callbacks = new WeakMap(), requests = new WeakMap(), pending = new Map();
  const windows = new Map();
  let active, press, serial = 0;

  function site(name, object, native) {
    if (sites.has(name)) {
      sites.set(name, false);
      stop();
    } else if (name === 'network') {
      sites.set(name, { object, send: object.sendRequest, native, original: native.sendRequest });
    } else sites.set(name, object ?? true);
    changed();
  }

  function readiness() {
    const binding = current(), net = sites.get('network');
    const result = {};
    if (!binding || !xhrReady() || sites.get('xhr') !== global.XMLHttpRequest ||
        global.__RNBoxDevTools?.networkHooks !== runtime.events.helpers.networkHooks) return result;
    const fabric = runtime.observing() && ['renderer','press','synthetic','dom','react','refresh'].every(k => sites.get(k));
    result.correlation = { ready: true, sources: fabric ? ['xhr','fabric','react'] : ['xhr'],
      measures: fabric ? ['send','loadend','handler','press','commit'] : ['send','loadend'] };
    // Advertise the verified JS half. Native must intersect this with its live collector.
    if (binding.transport && net && typeof net.original === 'function' && net.object.sendRequest === net.send &&
        net.native.sendRequest === net.original) {
      const validator = binding.validator;
      result.transport = { ready: true, sources: [validator.source], measures: validator.measures };
    }
    return result;
  }

  function clearPress(accepted) {
    const p = press;
    if (!p) return false;
    press = undefined;
    global.clearTimeout(p.timer);
    p.remove();
    // An early settlement cannot become positive after returning delivered:false.
    return graph.settle(p.ticket, accepted && p.used && p.ticket.done) === true;
  }
  function preparePress(event) {
    const { id, scope, tag, ticket } = event;
    const binding = current(), api = global.__RNBoxDevTools;
    if (press || !same(scope, binding?.scope) || !active?.correlation || active.id !== ticket?.traceId ||
        !readiness().correlation?.measures.includes('press') || 'bindTrace' in api) return { armed: false };
    const until = Math.min(active.until, now() + event.remainingMs);
    const armed = graph.arm(ticket, tag, until);
    if (!armed || armed.ordinary) return { armed: false };
    const p = press = { id, ticket: armed, used: false, remove() {
      if (Object.getOwnPropertyDescriptor(api, 'bindTrace')?.value === bindTrace) delete api.bindTrace;
    } };
    function bindTrace(install) {
      if (press !== p || p.bound || typeof install !== 'function' || now() >= armed.until) return false;
      p.bound = true;
      p.remove();
      try {
        install((payload, nonce) => {
          if (press !== p) return;
          if (p.used || nonce !== armed.nonce) return clearPress(false);
          p.used = true;
          graph.materialize(payload, nonce);
        });
        return true;
      } catch { clearPress(false); return false; }
    }
    try {
      Object.defineProperty(api, 'bindTrace', { configurable: true, value: bindTrace });
      p.timer = global.setTimeout(() => { if (press === p) clearPress(false); }, Math.max(0, armed.until - now()));
      return { armed: true };
    } catch { clearPress(false); return { armed: false }; }
  }
  function settlePress(event) {
    if (!press || !same(event.scope, current()?.scope) || press.id !== event.id ||
        event.nonce !== press.ticket.nonce) return { delivered: false };
    return { delivered: clearPress(event.nativeConfirmed === true) };
  }

  function update(key, section) {
    const r = find(key);
    if (r) {
      r.sections.transport = section;
      save(r);
    }
  }
  function send(p, type, fields) {
    const data = { traceId: p.trace.id, attempt: p.attempt, ...fields };
    const { transport, scope } = p.trace.binding;
    return transport({ type, scope, data });
  }
  function retire(p, reason) {
    if (!p || !pending.delete(p.attempt)) return;
    global.clearTimeout(p.timer);
    if (reason) {
      update(p.key, missing(reason));
      try { Promise.resolve(send(p, 'revoke', {})).catch(() => {}); } catch {}
    } else update(p.key, p.section);
  }
  function live(p) {
    return pending.get(p.attempt) === p && p.trace === active && now() < p.until;
  }
  function publish(p) {
    if (live(p) && p.sent && p.open && p.confirm && p.section) retire(p);
  }
  function submit(p, type, data) {
    try {
      Promise.resolve(send(p, type, data)).then(() => {
        p[type] = true;
        publish(p);
      }).catch(() => retire(p, 'unavailable'));
    } catch { retire(p, 'unavailable'); }
  }
  function confirm(p, rid) {
    if (!live(p)) return;
    if (p.rid !== undefined || !Number.isSafeInteger(rid) || rid < 0) return retire(p, 'ambiguous');
    p.rid = rid;
    submit(p, 'confirm', { rid });
  }
  function callback(xhr, fn) {
    const item = requests.get(xhr);
    if (!item || item.trace !== active || !find(item.key)) return fn;
    requests.delete(xhr);
    const wrapped = function (...args) {
      if (item.p && item.trace.binding.platform === 'ios') safe(confirm)(item.p, args[0]);
      return Reflect.apply(fn, this, args);
    };
    callbacks.set(wrapped, item);
    return wrapped;
  }
  function before(fn, rid, module, method) {
    const item = callbacks.get(fn);
    if (!item) return;
    callbacks.delete(fn);
    const net = sites.get('network');
    const record = find(item.key);
    if (!record || item.trace !== active || net?.native !== module || net.original !== method ||
        net.object.sendRequest !== net.send) return;
    const remainingMs = Math.floor(active.until - now());
    if (remainingMs < 1 || pending.size >= 32) return update(item.key, missing(remainingMs < 1 ? 'timeout' : 'dropped'));
    const p = item.p = { ...item, attempt: ++serial, until: active.until };
    record.sections.transport = { state: 'pending', dropped: 0 };
    pending.set(p.attempt, p);
    p.timer = global.setTimeout(() => retire(p, 'timeout'), remainingMs);
    submit(p, 'open', { remainingMs });
    return safe(sent => {
      if (!sent) return retire(p, 'interrupted');
      p.sent = true;
      if (p.trace.binding.platform === 'android') confirm(p, rid);
      publish(p);
    });
  }
  function transportComplete({ scope, data }) {
    const p = pending.get(data?.attempt);
    if (!p || !live(p) || p.trace.id !== data.traceId || !same(scope, p.trace.binding.scope) ||
        p.rid === undefined || p.rid !== data.rid || p.section) return;
    const section = data.section;
    if (!section || section.state === 'pending' || !p.trace.binding.validator.transport(section))
      return retire(p, 'unavailable');
    p.section = section;
    publish(p);
  }
  function stop(id) {
    const t = active;
    if (!t || (id && id !== t.id)) return;
    active = undefined;
    global.clearTimeout(t.timer);
    clearPress(false);
    graph.reset();
    windows.clear();
    for (const p of pending.values()) retire(p, 'interrupted');
    return t.id;
  }
  function start(q, id) {
    if (active && now() >= active.until) stop();
    if (active) fail('SESSION_BUSY');
    const ext = readiness();
    if (!q.extensions?.length || q.extensions.some(k => !ext[k]?.ready)) fail('UNSUPPORTED');
    const duration = q.durationMs ?? 60000;
    if (!Number.isInteger(duration) || duration < 1 || duration > 300000) fail('INVALID_REQUEST');
    const t = active = { id, binding: current(), until: now() + duration,
      correlation: q.extensions.includes('correlation'), transport: q.extensions.includes('transport') };
    t.timer = global.setTimeout(() => { if (active === t) stop(); }, duration);
    if (t.correlation) graph.start(() => active === t && now() < t.until, (key, action) => {
      const record = find(key);
      if (record?.window && record.handler !== undefined) {
        record.action = action;
        save(record);
      }
    });
  }
  function begin(key, xhr, record) {
    if (!active || !xhr || now() >= active.until) return;
    const ext = readiness();
    if (active.transport && ext.transport) requests.set(xhr, { key, trace: active });
    if (active.correlation && ext.correlation) {
      record.handler = graph.sent(key);
      record.window = { commits: [], dropped: 0 };
      if (ext.correlation.measures.includes('commit') && graph.root()) windows.set(key, graph.root());
    }
  }
  function commit(root, { seq, ms }) {
    if (!active || now() >= active.until) return;
    for (const [key, owner] of windows) {
      const r = find(key);
      if (!r || root !== owner || graph.root() !== root ||
          (r.row.durationMs !== undefined && ms > r.row.ms + r.row.durationMs + 3000)) {
        windows.delete(key);
        continue;
      }
      const { commits } = r.window;
      if (commits.length >= 28) { commits.shift(); r.window.dropped++; }
      commits.push({ seq, ms, after: r.loaded });
    }
  }
  function section(r, name) {
    if (r.row.source === 'fetch' && !r.row.delegated) return missing('notApplicable');
    if (name === 'correlation' && r.window)
      return graph.graph(r.row, r.handler, r.action, r.loaded, r.window);
    return r.sections[name] ?? missing('notObserved');
  }
  function cancelKey(key) {
    windows.delete(key);
    for (const p of pending.values()) if (p.key === key) retire(p, 'interrupted');
  }
  return { hooks: { ...graph.hooks, site: safe(site), callback: safe(callback), before: safe(before) },
    preparePress, settlePress, start, stop, section, commit, readiness, begin, cancelKey,
    transportComplete: safe(transportComplete), validator: wire,
    cancel(scope, id) { if (same(current()?.scope, scope) && press?.id === id) clearPress(false); } };
};
