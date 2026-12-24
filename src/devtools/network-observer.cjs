'use strict';

const { maskJson, maskHeader, maskHeaders, maskUrl, maskLimits } = require('@rnbox/client/network-mask');
const safe = fn => (...args) => { try { return fn(...args); } catch {} };
const own = (object, key) => object && Object.getOwnPropertyDescriptor(object, key)?.value;
const method = value => typeof value === 'string' && /^(GET|HEAD|POST|DELETE|PUT|PATCH|OPTIONS)$/i.test(value)
  ? value.toUpperCase() : 'OTHER';
const body = value => value == null ? { state: 'empty' } : maskJson(value);
const status = n => Number.isInteger(n) && n >= 100 && n <= 599 ? n : undefined;

// Only a masked draft survives open. Neither the caller stack nor a request object
// enters history. A fetch delegation is attached to one polyfill-created object.
module.exports = function observe({ global, hooks, lookup, begin, finish, respond, drop, find, take, reserve }) {
  const attempts = new WeakMap(), delegates = new WeakMap(), readers = new Map();
  let installed, fetching, fetchOriginal, observedFetch;
  let xhrReady = () => false;
  function cancel(key, abort = true) {
    const job = readers.get(key);
    if (!job) return;
    readers.delete(key);
    global.clearTimeout(job.timer);
    job.reader.onload = job.reader.onerror = job.reader.onabort = null;
    if (abort) safe(() => job.reader.abort())();
  }
  function read(key, blob) {
    if (!blob || !global.Blob || Object.getPrototypeOf(blob) !== global.Blob.prototype) return 'unsupported';
    const size = blob.size;
    if (!Number.isSafeInteger(size) || size < 0 || !global.FileReader) return 'unavailable';
    if (!size) return 'empty';
    if (size > maskLimits.bodyBytes) return 'tooLarge';
    if (readers.size >= 4) return 'overloaded';
    const reader = new global.FileReader();
    function settle(state) {
      if (!readers.has(key)) return;
      cancel(key, state === 'timeout');
      let result = { state: state || 'unavailable' };
      try { if (!state) result = maskJson(reader.result); } catch {}
      respond(key, result);
    }
    reader.onload = () => settle();
    reader.onerror = reader.onabort = () => settle('failed');
    readers.set(key, { reader, timer: global.setTimeout(() => settle('timeout'), 5000) });
    try { reader.readAsText(blob, 'UTF-8'); }
    catch { settle('unavailable'); }
  }
  function response(xhr, stock) {
    const attempt = attempts.get(xhr);
    if (!attempt?.key || attempt.observed || !find(attempt.key)) return;
    attempt.observed = true;
    const key = attempt.key;
    if (stock && (xhr._aborted || xhr._hasError)) return;
    const headers = maskHeaders(safe(() => xhr.getAllResponseHeaders?.())());
    const type = xhr.responseType;
    if (type === 'blob') {
      respond(key, { state: 'pending' }, headers);
      const state = read(key, xhr.response);
      if (state) respond(key, { state });
    } else {
      // The reviewed RN site runs before readystatechange, before a JSON getter can
      // hand its cached object to application code. Never stringify that object.
      const value = stock ? own(xhr, '_response') : own(xhr, 'response') ?? own(xhr, 'responseText');
      const result = !type || type === 'text' || type === 'json' ? body(value) : { state: 'unsupported' };
      respond(key, result, headers);
    }
  }
  hooks.response = safe(xhr => response(xhr, true));
  hooks.delegate = safe((xhr, fn) => {
    if (fetching && fn === fetchOriginal && xhrReady()) delegates.set(xhr, fetching);
  });
  function attach(xhr, attempt, key) {
    const types = ['abort','timeout','error','loadend'];
    function listener(event) {
      if (attempt.key !== key) return;
      if (event.type !== 'loadend') { attempt.failure = event.type; return; }
      end(attempt.failure);
    }
    function detach() {
      for (const type of types) safe(() => xhr.removeEventListener(type, listener))();
    }
    function end(forced) {
      if (attempt.key !== key) return;
      const same = attempts.get(xhr) === attempt;
      if (same && !forced && !attempt.observed) safe(response)(xhr, false);
      const code = same && safe(() => status(xhr.status))();
      attempt.key = attempt.end = undefined;
      detach();
      safe(finish)(key, forced || (code ? 'done' : 'error'), code || undefined, !forced || !!attempt.failure);
    }
    try {
      for (const type of types) xhr.addEventListener(type, listener);
    } catch { detach(); return false; }
    if (attempts.get(xhr) !== attempt) {
      detach();
      return false;
    }
    attempt.end = end;
    return true;
  }
  function installXHR() {
    const proto = global.XMLHttpRequest?.prototype;
    if (!proto || typeof proto.open !== 'function' || typeof proto.send !== 'function') return;
    const { open, send, setRequestHeader } = proto;
    function observedOpen(...args) {
      const previous = attempts.get(this);
      const draft = { method: method(args[0]), url: maskUrl(args[1]) };
      if (!this || !['object','function'].includes(typeof this)) return Reflect.apply(open, this, args);
      attempts.set(this, draft);
      try { return Reflect.apply(open, this, args); }
      catch (error) {
        // open can change the destination before throwing. Only a successful
        // nested open can still establish which request owns later events.
        if (attempts.get(this) === draft) attempts.delete(this);
        take(draft);
        draft.end?.('abort');
        throw error;
      } finally {
        if (previous) {
          take(previous);
          previous.end?.('abort');
        }
      }
    }
    function observedHeader(...args) {
      const draft = attempts.get(this);
      const result = Reflect.apply(setRequestHeader, this, args);
      if (draft && !draft.sent && attempts.get(this) === draft) {
        const pair = maskHeader(args[0], args[1]);
        if (pair) {
          const headers = take(draft) ?? [];
          if (headers.length < maskLimits.headers) headers.push(pair);
          reserve(draft, headers);
        }
      }
      return result;
    }
    function observedSend(...args) {
      const draft = attempts.get(this);
      let end;
      if (draft && !draft.sent && this.readyState === 1) {
        draft.sent = true;
        try {
          const delegation = delegates.get(this);
          delegates.delete(this);
          const key = draft.key = {};
          if (attach(this, draft, key)) {
            end = draft.end;
            const { method, url } = draft;
            begin(key, this, { method, url, headers: take(draft) ?? [] },
              body(args[0]), delegation?.caller ?? lookup(), !!delegation);
            if (delegation) delegation.sent = true;
          } else drop();
        } catch { drop(); }
      }
      try { return Reflect.apply(send, this, args); }
      catch (error) { end?.('error'); throw error; }
    }
    proto.open = observedOpen;
    proto.send = observedSend;
    if (typeof setRequestHeader === 'function') proto.setRequestHeader = observedHeader;
    xhrReady = () => global.XMLHttpRequest?.prototype === proto && proto.open === observedOpen &&
      proto.send === observedSend && (typeof setRequestHeader !== 'function' || proto.setRequestHeader === observedHeader);
  }

  // A standalone fetch has no proven XHR. Observe settlement without cloning the
  // response, consuming a stream or returning a replacement promise to the caller.
  function bypass(frame, args, promise, failed) {
    const key = {};
    const input = args[0], init = args[1];
    const draft = { method: method(own(init,'method') ?? own(input,'method') ?? 'GET'),
      url: maskUrl(typeof input === 'string' ? input : own(input,'url')) };
    begin(key, undefined, draft, init ? body(own(init,'body')) : { state:'unavailable' }, frame.caller, false, frame.ms);
    respond(key, { state: 'unavailable' });
    if (failed) return finish(key, 'error');
    try {
      Promise.prototype.then.call(promise, safe(result => finish(key, 'done', safe(() => status(result?.status))())),
        safe(() => finish(key, 'error')));
    } catch { finish(key, 'error'); }
  }
  // Expo replaces RN's fetch after setup-env. Identify its lazy getter at the
  // installation site and its function on module evaluation. Never force it
  // during readiness, invoke an app getter, or take over the Expo descriptor.
  const descriptor = () => Object.getOwnPropertyDescriptor(global, 'fetch');
  const expoResponses = new WeakMap();
  let rnGetter, expoGetter, expoFetch;
  hooks.fetchGetter = safe(rn => {
    const d = descriptor();
    if (!d?.configurable || !d.get || !d.set) return;
    if (rn) rnGetter = d.get;
    else expoGetter = d.get;
  });
  hooks.expoFetch = fn => { expoFetch = fn; };

  function pairs(headers) {
    const result = [];
    if (Array.isArray(headers)) {
      for (let i = 0; i < Math.min(headers.length, maskLimits.headers); i++) {
        const pair = own(headers, i);
        if (!Array.isArray(pair)) continue;
        const masked = maskHeader(own(pair, 0), own(pair, 1));
        if (masked) result.push(masked);
      }
    }
    return result;
  }
  hooks.expoBegin = safe((fn, url, verb, value, headers) => {
    if (fn !== expoFetch || descriptor()?.value !== fn) return;
    const key = {};
    begin(key, undefined, { method: method(verb ?? 'GET'), url: maskUrl(url), headers: pairs(headers) },
      body(value), lookup(), false);
    return safe(result => {
      if (!result) return finish(key, 'error');
      if (find(key)) {
        expoResponses.set(result, key);
        respond(key, { state: 'unavailable' }, safe(() => pairs(result._rawHeaders))());
      }
      finish(key, 'done', safe(() => status(result.status))());
    });
  });
  hooks.expoClone = safe((original, clone) => {
    const key = expoResponses.get(original);
    if (key && find(key)) expoResponses.set(clone, key);
  });
  hooks.expoText = safe((response, text) => {
    const key = expoResponses.get(response);
    if (key && find(key)?.sections.response.state === 'unavailable') respond(key, body(text));
  });
  hooks.expoRead = safe((response, promise) => {
    const key = expoResponses.get(response);
    if (!key || !find(key)) return;
    Promise.prototype.then.call(promise, text => hooks.expoText(response, text),
      safe(() => respond(key, { state: 'failed' })));
  });

  function installFetch() {
    const d = descriptor();
    if (!d || (d.get && d.get !== rnGetter)) return;
    fetchOriginal = global.fetch;
    if (typeof fetchOriginal !== 'function' || fetchOriginal === expoFetch || !descriptor()?.writable) return;
    observedFetch = function (...args) {
      const previous = fetching;
      const frame = fetching = { caller: lookup(), ms: global.performance.now() };
      let result, failed = true;
      try {
        result = Reflect.apply(fetchOriginal, this, args);
        failed = false;
        return result;
      } finally {
        fetching = previous;
        if (!frame.sent) safe(bypass)(frame, args, result, failed);
      }
    };
    if (own(fetchOriginal, 'polyfill') === true) observedFetch.polyfill = true;
    global.fetch = observedFetch;
  }
  function install() {
    if (installed) return;
    installed = true;
    safe(installXHR)();
    safe(installFetch)();
  }
  function sources() {
    const xhr = xhrReady() ? 'ready' : global.XMLHttpRequest ? 'unavailable' : 'missing';
    const d = descriptor();
    const ready = d?.get ? d.get === expoGetter :
      typeof d?.value === 'function' && (d.value === observedFetch || d.value === expoFetch);
    const fetch = ready ? 'ready' : d ? 'unavailable' : 'missing';
    if (xhr === 'ready' || fetch === 'ready') return { xhr, fetch };
  }
  return { install, sources, xhrReady: () => xhrReady(), cancel, reading: key => readers.has(key),
    reset() { for (const key of readers.keys()) cancel(key); } };
};
