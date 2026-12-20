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
    if (s) send({ op: 'close', ...s.key });
  }
  function activate(scope, extensions, until) {
    const start = now(), remainingMs = Math.floor(until - start);
    if (session || remainingMs < 1 || remainingMs > 300000 || typeof control !== 'function') return false;
    const press = extensions.includes('correlation');
    let binding = false, bound = false;
    const s = { until, lease: Math.min(until, start + 2000) };
    // Only the synchronous JSI installer can receive the private callback.
    // Never publish materialize, the WeakMap or an operation that returns a handle.
    function bindTrace(install) {
      if (!binding || bound || typeof install !== 'function') return false;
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
    if (press !== bound || !active(s)) { close(); return false; }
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
  function signal(op, value) {
    const s = session;
    return !!active(s) && value.epoch === s.key.epoch && value.captureId === s.key.captureId &&
      value.generation === s.key.generation && send({ op, value }) === true && !!active(s);
  }
  function drain() {
    const s = session;
    if (!active(s)) return [];
    const result = send({ op: 'drain', ...s.key });
    return active(s) && Array.isArray(result) && result.length <= 32 ? result : [];
  }
  function transfer(open) {
    if (!active(session) || typeof forward !== 'function' || bridge.traceForward !== forward) return;
    const permit = JSON.stringify(open);
    // The caller selects this or the original void send once, outside observer catches.
    return (...args) => Reflect.apply(forward, bridge, [permit, ...args]);
  }
  return { activate, close, renew, signal, drain, transfer, epoch: () => active(session) ? session.key.epoch : undefined };
};
