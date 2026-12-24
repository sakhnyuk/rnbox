'use strict';

// The transformer includes these factories as ordinary source in setup-env.
// All mutable state is local to the Hermes instance, never to Metro or a host.
module.exports = function install(global, createInspector, createRecorder, createEvents, scope) {
  if (global.__RNBoxDevTools) return;
  const sources = new WeakMap();
  const hooks = new WeakMap();
  const roots = new Set();
  const commits = [];
  const now = () => global.performance.now();
  let commitSeq = 0;
  let unavailable = 'React DevTools initialization marker missing';
  let connected = false, observer;
  const observing = () => !unavailable && observer === global.__REACT_DEVTOOLS_GLOBAL_HOOK__?.onCommitFiberRoot;

  class Failure {
    constructor(code, reason) { this.code = code; this.reason = reason; }
  }
  function fail(code, reason) { throw new Failure(code, reason); }
  function bytes(text) {
    // Upper bound in UTF-8, counting each surrogate independently.
    let count = text.length;
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      count += ch <= 127 ? 0 : ch <= 2047 ? 1 : 2;
    }
    return count;
  }
  function fits(item, budget) {
    budget.bytes -= bytes(JSON.stringify(item)) + 1;
    return budget.bytes >= 0;
  }
  const inspector = createInspector?.({ roots, sources, hooks, fail, now, fits, session: scope?.session, maskText: scope?.maskText, protectedField: scope?.protectedField });

  const recorder = createRecorder?.({ global, roots, inspector, fail, now, bytes, embedded: !!scope, sequence: () => commitSeq });

  const events = createEvents?.({ global, inspector, recorder, fail, now, session: scope?.session });

  function observe() {
    if (!inspector || !unavailable) return;
    unavailable = 'React DevTools hook unavailable';
    try {
      const hook = global.__REACT_DEVTOOLS_GLOBAL_HOOK__;
      if (typeof hook?.onCommitFiberRoot !== 'function') return;
      const original = hook.onCommitFiberRoot;
      observer = hook.onCommitFiberRoot = function (...args) {
        try {
          const root = args[1];
          const current = root.current;
          if (current.child) roots.add(root);
          else roots.delete(root);
          const summary = { seq: ++commitSeq, ms: now() };
          if ((current.mode & 2) && Number.isFinite(current.actualDuration) && current.actualDuration >= 0) {
            summary.durationMs = current.actualDuration;
          }
          commits.push(summary);
          if (commits.length > 100) commits.shift();
          global.__RNBoxDiagnostics?.commit(root, args[3], commitSeq);
          recorder?.commit(root, summary);
          events?.commit?.(root, summary);
        } catch {
          // A failed observation must not interfere with React DevTools.
        }
        return original.apply(this, args);
      };
      unavailable = undefined;
    } catch {}
  }

  const name = value => typeof value === 'string' && value.length <= 256 && /\S/.test(value);
  const positive = value => Number.isInteger(value) && value > 0 && value <= 2147483647;
  function valid(q) {
    if (!positive(q.timeoutMs)) return false;
    const only = (...keys) => Object.keys(q).every(k => ['id', 'op', 'timeoutMs', ...keys].includes(k));
    switch (q.op) {
      case 'owners':
        return only('tags') && Array.isArray(q.tags) && q.tags.length <= 512 &&
          q.tags.every(positive) && new Set(q.tags).size === q.tags.length;
      case 'react':
        return only('tag', 'component') && (q.tag === undefined || positive(q.tag)) &&
          (q.component === undefined || name(q.component));
      case 'beginAction': case 'endAction':
        return (only('actionId', 'kind', 'tag') || (q.op === 'endAction' && q.cancel === true &&
          only('actionId', 'kind', 'tag', 'cancel'))) && name(q.actionId) &&
          (q.kind === 'back' ? q.tag === undefined : ['press', 'fill'].includes(q.kind) && positive(q.tag));
      case 'network':
        return only('mode') && ['read', 'clear'].includes(q.mode);
      case 'profile': case 'trace':
        return ['start', 'read', 'stop'].includes(q.mode) && (q.op === 'profile' ?
          only('mode') : only('mode', 'actionId', 'recordingId') && name(q.actionId) && name(q.recordingId));
      default: return false;
    }
  }
  function dispatch(q) {
    if (!valid(q)) fail('UNSUPPORTED', 'Invalid DevTools request');
    if (scope) {
      if (!observing()) fail('UNSUPPORTED', 'React observer unavailable');
    }
    if (unavailable) {
      if (q.op === 'beginAction') return { armed: false, reason: unavailable };
      if (q.op === 'endAction') return { handlerDelivered: 'unknown', source: 'react', reason: unavailable };
      fail('UNSUPPORTED', unavailable);
    }
    if (q.op === 'owners' || q.op === 'react') {
      const result = inspector.inspect(q, commitSeq, now() + q.timeoutMs);
      if (q.op === 'react') result.commits = commits;
      return result;
    }
    if (q.op === 'profile' || q.op === 'trace') return recorder.command(q);
    if (q.op === 'network') return events.network(q);
    return events.command(q);
  }
  function connect(bridge) {
    global.__RNBoxDiagnostics?.connect(bridge);
    if (unavailable) global.__RNBoxDiagnostics?.incomplete();
    if (connected || !bridge || typeof global.RN$registerCallableModule !== 'function') return;
    function request(json) {
      let q;
      if (typeof json !== 'string' || json.length > 16384) return;
      try { q = JSON.parse(json); } catch { return; }
      if (!name(q?.id)) return;
      const id = q.id;
      if (!scope && q.op === 'endAction' && valid(q) && events.deferEnd(q, () => respond(q, id))) return;
      respond(q, id);
    }
    function respond(q, id) {
      let response;
      try {
        const result = dispatch(q);
        response = JSON.stringify({ id, ok: true, result });
        if (bytes(response) > 256 * 1024) fail('HOST_ERROR', 'DevTools reply too large');
      } catch (error) {
        const failure = error instanceof Failure ? error : new Failure('HOST_ERROR', 'DevTools inspection failed');
        response = JSON.stringify({ id, ok: false, code: failure.code, reason: failure.reason });
      }
      bridge.reply(response);
    }
    if (!scope && !unavailable) {
      try { events.observeNetwork(); } catch {}
    }
    global.RN$registerCallableModule('RNBoxDevTools', () => ({ request }));
    connected = true;
    bridge.ready();
  }
  global.__RNBoxDevTools = {
    source(element, file, line, column) {
      const props = inspector.own(element, 'props');
      if (props && typeof props === 'object') sources.set(props, { file, line, column });
      return element;
    },
    hook(pair, file, line, column, label) {
      const dispatch = inspector.own(pair, 1);
      if (typeof dispatch === 'function') hooks.set(dispatch, { file, line, column, label });
      return pair;
    },
    ...(scope && { refreshInstalled(prior) {
      const next = global.__REACT_DEVTOOLS_GLOBAL_HOOK__?.onCommitFiberRoot;
      if (prior === observer && typeof next === 'function') observer = next;
    } }),
    observe, ...(scope?.session ? { invalidateMap: scope.invalidateMap } : { connect }), ...events?.helpers,
  };
  if (scope?.session) return {
    observing, dispatch, recorder, inspector, roots, events, now, bytes,
    reset() {
      recorder.disconnect();
      inspector.reset();
      commits.length = 0;
      commitSeq = 0;
    },
  };
};
