'use strict';

const createHistory = require('./network-history.cjs');
const createTrace = require('./network-session-trace.cjs');
const observe = require('./network-observer.cjs');
const fields = ['request','response','headers','timing','initiator'];
const fail = code => { throw { code, outcome: 'rejected' }; };
const info = ({ state }) => ({ state });
const copy = value => JSON.parse(JSON.stringify(value));

// A fallback identity is local to this history and carries no URL-derived bytes.
function routeId() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const n = Math.floor(Math.random() * 16);
    return (c === 'x' ? n : (n & 3) | 8).toString(16);
  });
}

module.exports = function createNetwork({ global, runtime, locations }) {
  let binding, history, generation = 1, pending = 0;
  const hooks = runtime.events.helpers.networkHooks;
  const trace = createTrace({ global, runtime, fail, current: () => binding,
    find: key => history.find(key), save: record => history.save(record, {}),
    changed: () => binding?.onChange(), xhrReady: () => observer.xhrReady() });
  Object.assign(hooks, trace.hooks);
  runtime.events.commit = trace.commit;
  const observer = observe({ global, hooks, lookup, begin, respond, finish, drop: () => history.drop(),
    find: key => history.find(key), take: key => history.take(key), reserve: (key, value) => history.reserve(key, value) });
  Object.freeze(hooks);
  function reset() {
    trace.stop();
    observer.reset();
    history = createHistory(runtime.bytes, key => {
      observer.cancel(key);
      trace.cancelKey(key);
    }, fail);
    pending = 0;
  }
  reset();

  function lookup() {
    try {
      const revision = locations.revision();
      return locations.lookup(revision, new Error().stack);
    } catch { return { reason: 'unavailable' }; }
  }
  function invalidateMap() {
    for (const record of history.entries()) {
      if (record.sections.initiator.revision) {
        record.sections.initiator = { reason: 'staleMap' };
        history.save(record, {});
      }
    }
  }
  function begin(key, xhr, draft, request, initiator, delegated, ms = runtime.now()) {
    key.generation = generation;
    const response = { state: 'pending' };
    const row = { method: draft.method, source: delegated || !xhr ? 'fetch' : 'xhr',
      ...(delegated && { delegated: true }), ...(draft.url ? { url: draft.url } : { routeId: routeId() }),
      ms, state: 'pending', request: info(request), response: info(response) };
    const sections = { request, response, initiator, timing: { sendMs: ms },
      headers: draft.headers ? { request: draft.headers.slice() } : {} };
    pending++;
    history.add(key, row, sections, record => trace.begin(key, xhr, record));
  }
  function respond(key, response, headers) {
    const record = history.find(key);
    if (!record) return;
    record.sections.response = response;
    if (headers) record.sections.headers.response = headers;
    history.save(record, { response: info(response) });
  }
  function finish(key, state, status, loaded) {
    if (key.generation !== generation) return;
    pending--;
    const record = history.find(key);
    if (!record) return;
    const { row, sections } = record;
    const durationMs = Math.max(0, runtime.now() - row.ms);
    sections.timing.loadendMs = row.ms + durationMs;
    record.loaded = !!loaded;
    if (state !== 'done') {
      observer.cancel(key);
      trace.cancelKey(key);
      sections.response = { state: 'failed' };
    } else if (sections.response.state === 'pending' && !observer.reading(key)) sections.response = { state: 'unavailable' };
    history.save(record, { state, durationMs, ...(status && { status }), response: info(sections.response) });
  }
  function ready() {
    const networkSources = observer.sources();
    return networkSources ? { networkSources, networkInspector: { fields: fields.slice(), extensions: trace.readiness() } } : {};
  }
  const visible = (row, sources) => sources[row.source] === 'ready' && (!row.delegated || sources.xhr === 'ready');
  function ordinary(sources) {
    const source = sources.fetch !== 'ready' ? 'xhr' : sources.xhr === 'ready' ? 'mixed' : 'fetch';
    const requests = [];
    let dropped = history.loss(), budget = 1024 * 1024 - 2048;
    for (const { row, sections } of [...history.entries()].reverse()) {
      const { source: via, seq, startSeq, ...meta } = row;
      if (!visible(row, sources)) { dropped++; continue; }
      const item = { ...meta, via, ...sections.initiator, request: sections.request,
        response: sections.response, headers: sections.headers };
      const bytes = runtime.bytes(JSON.stringify(item)) + 1;
      if (bytes > budget) { dropped++; continue; }
      budget -= bytes;
      requests.push(item);
    }
    return { generation, source, pendingRequests: pending, dropped, requests: requests.reverse() };
  }
  function inspect(q, context, live) {
    const { action } = q;
    const base = { action, generation };
    if (action === 'start') {
      trace.start(q, context.id);
      const head = history.page({ mode: 'head', after: 0 });
      return { ...base, traceId: context.id, cursor: head.through, dropped: head.dropped };
    }
    if (action === 'stop') {
      const traceId = trace.stop(q.traceId);
      if (!traceId) fail('NOT_FOUND');
      return { ...base, traceId, stopped: true };
    }
    if (action === 'clear') return { ...base, cleared: true };
    if (action === 'list') {
      if (q.generation !== undefined && q.generation !== generation) fail('STALE_CURSOR');
      const page = history.page(q);
      const rows = page.rows.filter(row => visible(row, live.networkSources));
      page.lost += page.rows.length - rows.length;
      page.rows = rows;
      return { ...base, ...page };
    }
    if (action !== 'get') fail('INVALID_REQUEST');
    if (q.generation !== generation) fail('STALE_REF');
    const record = [...history.entries()].find(r => r.row.id === q.rowId);
    if (!record) fail('EVICTED');
    if (!visible(record.row, live.networkSources)) fail('UNAVAILABLE');
    const sections = {};
    for (const name of q.selection.include ?? fields) {
      if (fields.includes(name)) sections[name] = record.sections[name];
      else if (live.networkInspector.extensions[name]?.ready) sections[name] = trace.section(record, name);
      else fail('UNSUPPORTED');
    }
    return { ...base, row: record.row, sections };
  }
  function dispatch(q, context) {
    if (!binding || binding.scope.runtime !== context.runtime || binding.scope.connectionId !== context.connectionId)
      fail('STALE_TARGET');
    if (context.signal?.aborted) fail('CANCELLED');
    if (!(context.timeoutMs > 0)) fail('TIMEOUT');
    const live = ready();
    if (!live.networkSources) fail('UNAVAILABLE');
    const ordinaryCall = q.op === 'network';
    if (!ordinaryCall && q.op !== 'networkInspector') fail('INVALID_REQUEST');
    if ((ordinaryCall ? q.mode : q.action) === 'clear') {
      generation++;
      reset();
    }
    for (const { sections } of history.entries()) {
      if (sections.initiator.revision && sections.initiator.revision !== locations.revision()) {
        invalidateMap();
        break;
      }
    }
    const result = ordinaryCall ? ordinary(live.networkSources) : inspect(q, context, live);
    if (!ordinaryCall) {
      const tooLarge = () => runtime.bytes(JSON.stringify(result)) > 256 * 1024 - 2048;
      for (const side of ['response', 'request']) {
        if (result.sections?.[side]?.shape && tooLarge()) result.sections[side] = { state: 'ready', truncated: true };
      }
      if (tooLarge()) fail('TOO_LARGE');
    }
    return copy(result);
  }
  function disconnect() {
    trace.stop();
    binding = undefined;
    for (const record of history.entries()) {
      delete record.window;
      delete record.action;
      delete record.handler;
      delete record.sections.transport;
    }
  }
  return {
    install: observer.install, ready, dispatch, disconnect, invalidateMap,
    configure({ scope, platform }, onChange, transport) {
      disconnect();
      binding = { scope, platform, onChange, transport, validator: trace.validator(platform) };
    },
    cancel: trace.cancel, preparePress: trace.preparePress, settlePress: trace.settlePress,
    transportComplete: trace.transportComplete,
  };
};
