'use strict';

module.exports = function createEvents({ global, recorder, inspector, now, fail }) {
  let armed, active, fetchSite;
  function reset() {
    if (armed) global.clearTimeout(armed.timer);
    armed = undefined;
  }
  // Fabric may flush the event after the native endAction call. Wait at most
  // two frame boundaries, and only for this exact observation.
  function deferEnd(q, respond) {
    const ticket = armed;
    if (q.cancel || !ticket || ticket.delivered || ticket.actionId !== q.actionId ||
        ticket.kind !== q.kind || ticket.tag !== q.tag || now() >= ticket.until ||
        typeof global.requestAnimationFrame !== 'function') return false;
    global.requestAnimationFrame(() => {
      if (ticket !== armed || ticket.delivered || now() >= ticket.until) respond();
      else global.requestAnimationFrame(respond);
    });
    return true;
  }
  function command(q) {
    if (armed && now() >= armed.until) reset();
    const { kind, tag, actionId } = q;
    const trace = recorder?.current();
    if (q.op === 'beginAction') {
      if (armed || (trace?.trace && trace.actionId !== actionId)) fail('SESSION_BUSY', 'Different action active');
      recorder?.mark({ type: 'action', actionId, kind, tag });
      if (kind === 'back') return { armed: false, reason: 'No JS back observer' };
      const until = now() + q.timeoutMs;
      const canonical = inspector.target(tag, until);
      if (!canonical) return { armed: false, reason: 'No unique current Fabric target' };
      const remaining = until - now();
      if (remaining <= 0) fail('TIMEOUT', 'Action expired');
      const ticket = { until, actionId, kind, tag, canonical, delivered: false };
      ticket.timer = global.setTimeout(() => { if (armed === ticket) reset(); }, remaining);
      armed = ticket;
      return { armed: true };
    }
    const result = { handlerDelivered: 'unknown', source: 'react' };
    if (!armed || armed.actionId !== actionId || armed.kind !== kind || armed.tag !== tag) {
      return { ...result, reason: 'No matching active observation' };
    }
    const delivered = !q.cancel && armed.delivered;
    reset();
    return delivered ? { ...result, handlerDelivered: 'yes' } : { ...result, reason: 'No matching handler observed' };
  }

  // Invoked only at RN's existing call sites. Preserve receiver, result and
  // exceptions. A callback is evidence of delivery, never evidence of change.
  function call(kind, event, fn, receiver, argument) {
    const prior = active;
    active = undefined;
    try {
      if (armed && kind === armed.kind && now() < armed.until && typeof fn === 'function' &&
          event.currentTarget && event.currentTarget === event.target &&
          event.currentTarget === armed.canonical.publicInstance && event.currentTarget.__nativeTag === armed.tag) {
        const { actionId, tag } = armed;
        armed.delivered = true;
        const r = recorder?.current();
        active = { actionId, token: r?.token };
        recorder?.mark({ type: 'handler', actionId, kind, tag });
      }
    } catch {}
    try { return Reflect.apply(fn, receiver, [argument]); }
    finally { active = prior; }
  }

  // Track only a direct lexical fetch/setter. No globally active action is
  // kept across an await and no application promise is wrapped.
  function enter() {
    const r = recorder?.current();
    if (active && r?.trace && r.token === active.token) r.pendingHandlers++;
    return active;
  }
  function leave(captured) {
    const r = recorder?.current();
    if (captured && r?.trace && r.token === captured.token) r.pendingHandlers--;
  }
  function site(fn, kind, file, line, column, captured) {
    const action = arguments.length === 6 ? captured : active;
    const source = { file, line, column };
    return function (...args) {
      const prior = fetchSite;
      if (kind === 'fetch') fetchSite = { source, action };
      else if (!action || action.token === recorder?.current()?.token) {
        recorder?.mark({ type: 'dispatch', source, actionId: action?.actionId });
      }
      try { return Reflect.apply(fn, undefined, args); }
      finally { fetchSite = prior; }
    };
  }

  let available = false;
  let ready = () => false;
  let requests = [], dropped = 0, pending = 0, serial = 0, generation = 0;
  function network(q) {
    if (!available) fail('UNSUPPORTED', 'XMLHttpRequest unavailable');
    if (q.mode === 'clear') {
      generation++;
      requests = [];
      dropped = pending = 0;
    }
    return { source: 'xhr', dropped, pendingRequests: pending, requests };
  }
  let detailsReady = () => false;
  function observeNetwork(details) {
    const prototype = global.XMLHttpRequest?.prototype;
    if (!prototype || available) return;
    const { open, send } = prototype;
    if (typeof open !== 'function' || typeof send !== 'function') return;
    const attempts = new WeakMap();
    const failures = ['abort', 'timeout', 'error'];

    function revoke() {
      const previous = details;
      details = undefined;
      try { previous?.disconnect(); } catch {}
    }
    function notify(name, ...args) {
      // Metadata has its own lifetime. While capture is off there is no
      // detail to collect or to authorize, even if a stopped history exists.
      // Starts, reads, readiness checks and active callbacks still revalidate.
      try {
        if (details?.active() && detailsReady()) details[name](...args);
      } catch { revoke(); }
    }
    function observedOpen(...args) {
      if (!this || (typeof this !== 'object' && typeof this !== 'function')) return Reflect.apply(open, this, args);
      const previous = attempts.get(this);
      // RN dispatches OPENED inside open. An abort and nested open there own
      // the XHR even if the outer call subsequently returns or throws.
      const attempt = {};
      attempts.set(this, attempt);
      let result;
      try { result = Reflect.apply(open, this, args); }
      catch (error) {
        // A failed open can have changed the URL. Never revive a permission.
        if (attempts.get(this) === attempt) attempts.delete(this);
        else previous?.finish?.('abort');
        throw error;
      }
      previous?.finish?.('abort');
      if (attempts.get(this) !== attempt) return result;
      const verb = typeof args[0] === 'string' && args[0].length < 8 ? args[0].toUpperCase() : '';
      const method = /^(GET|HEAD|POST|DELETE|PUT|PATCH|OPTIONS)$/.test(verb) ? verb : 'OTHER';
      attempt.method = method;
      if (details) notify('open', this, method, args[1]);
      return result;
    }

    // Listener closures never capture the arguments to send. Only the optional
    // observer sees the body, synchronously, before calling the original method.
    function begin(xhr, attempt) {
      const { method } = attempt;
      const action = fetchSite ? fetchSite.action : active;
      const id = ++serial;
      const row = { id, method, state: 'pending', ms: now(), source: fetchSite?.source, actionId: action?.actionId };
      const epoch = generation;
      const note = event => {
        if (attempt.finish === finish && failures.includes(event.type)) row.state = event.type;
      };
      const end = () => finish();
      function detach() {
        try { xhr.removeEventListener('loadend', end); } catch {}
        for (const type of failures) {
          try { xhr.removeEventListener(type, note); } catch {}
        }
      }
      function finish(forced) {
        if (attempt.finish !== finish) return;
        attempt.finish = undefined;
        detach();
        if (epoch === generation) pending--;
        row.durationMs = Math.max(0, now() - row.ms);
        if (forced) row.state = forced;
        else {
          try {
            const status = xhr.status;
            if (Number.isInteger(status) && status > 0 && status <= 599) row.status = status;
          } catch {}
        }
        if (row.state === 'pending') row.state = row.status ? 'done' : 'error';
        const r = recorder?.current();
        if (tracked && r?.token === token) {
          r.pendingRequests--;
          recorder?.mark({ type: 'response', requestId: id, status: row.status, state: row.state,
            durationMs: row.durationMs, actionId: row.actionId });
        }
        if (details) {
          // A failed reopen can leave an old listener attached. Its loadend
          // is no longer evidence that the response belongs to this profile.
          if (attempts.get(xhr) === attempt) notify('finish', xhr, id, row.state, row.status, row.durationMs);
          else notify('finish', xhr, id, 'abort', undefined, row.durationMs);
        }
      }
      try {
        for (const type of failures) xhr.addEventListener(type, note);
        xhr.addEventListener('loadend', end);
      } catch (error) {
        detach();
        throw error;
      }
      if (attempts.get(xhr) !== attempt) {
        detach();
        return;
      }
      requests.push(row);
      pending++;
      if (requests.length > 100) { requests.shift(); dropped++; }
      const token = recorder?.current()?.token;
      const tracked = token && (!action || action.token === token);
      if (tracked) {
        recorder.current().pendingRequests++;
        recorder?.mark({ type: 'request', requestId: id, method, source: row.source, actionId: row.actionId });
      }
      attempt.finish = finish;
      return row;
    }

    function observedSend(...args) {
      const attempt = attempts.get(this);
      let finish;
      if (attempt?.method && !attempt.finish) {
        try {
          if (this.readyState === 1) {
            const row = begin(this, attempt);
            if (!row) dropped++;
            else {
              finish = attempt.finish;
              if (details) notify('send', this, row.id, row.method, row.ms, row.source, args[0]);
            }
          }
        } catch {
          // An unobservable request is a loss, not a network failure.
          dropped++;
        }
      }
      try { return Reflect.apply(send, this, args); }
      catch (error) {
        finish?.('error');
        throw error;
      }
    }

    prototype.open = observedOpen;
    prototype.send = observedSend;
    ready = () => global.XMLHttpRequest?.prototype === prototype &&
      prototype.open === observedOpen && prototype.send === observedSend;
    available = true;
    if (!details) return;
    const header = prototype.setRequestHeader;
    if (typeof header !== 'function') return revoke();
    function observedHeader(...args) {
      const attempt = attempts.get(this);
      const result = Reflect.apply(header, this, args);
      if (details && attempt?.method && attempts.get(this) === attempt) notify('header', this, args[0], args[1]);
      return result;
    }
    prototype.setRequestHeader = observedHeader;
    detailsReady = () => {
      if (details && (!ready() || prototype.setRequestHeader !== observedHeader || details.matches?.() === false)) revoke();
      return !!details;
    };
  }

  return { command, deferEnd, network, observeNetwork, ready: () => ready(), detailsReady: () => detailsReady(),
    helpers: { call, site, enter, leave } };
};
