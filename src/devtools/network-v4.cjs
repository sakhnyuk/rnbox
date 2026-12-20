'use strict';

// Serialized into setup-env. No module-level runtime, peer or attempt state.
// Native scopes have an immutable deadline and an independently expiring lease.
module.exports = function nativeChannel(bridge, api, now, materialize) {
  const control = bridge.traceV4;
  const forward = bridge.traceForward;
  let session;
  function send(command) {
    try {
      if (bridge.traceABI !== 1 || control !== bridge.traceV4) return;
      const result = Reflect.apply(control, bridge, [JSON.stringify(command)]);
      if (typeof result === 'string' && result.length <= 262144) return JSON.parse(result);
    } catch { /* Refuse observation without touching the app operation. */ }
  }
  function active(s) {
    return s && session === s && now() < s.lease && now() < s.until &&
      bridge.traceV4 === control && bridge.traceABI === 1;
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
      if (send({ op, value: open }) !== true || !active(s) || now() >= deadline) return false;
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
    return send({ op, value: { ...s.key, attempt, rid } }) === true && !!active(s) && now() < p.deadline;
  }
  function drain() {
    const s = session;
    if (!active(s) || !s.transport || !s.permits.size) return [];
    const result = send({ op: 'drain', ...s.key });
    return active(s) && Array.isArray(result) && result.length <= 32 ? result : [];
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
  return { activate, close, renew, signal, drain, transfer, epoch: () => active(session) ? session.key.epoch : undefined };
};
