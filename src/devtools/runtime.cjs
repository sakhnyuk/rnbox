'use strict';

// The transformer includes these factories as ordinary source in setup-env.
// All mutable state is local to the Hermes instance, never to Metro or a host.
module.exports = function install(global, createInspector, createRecorder, createEvents, scope,
    createPolicy, createBody, createHistory, createNetwork, createWire, createStack, createTrace, createValidator, createCorrelation) {
  if (global.__RNBoxDevTools) return;
  const sources = new WeakMap();
  const hooks = new WeakMap();
  const roots = new Set();
  const commits = [];
  const now = () => global.performance.now();
  let commitSeq = 0;
  let unavailable = 'React DevTools initialization marker missing';
  let connected = false, observer;
  const allowed = op => !scope || scope.policy.capabilities.includes(op);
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
  const inspector = createInspector?.({ roots, sources, hooks, fail, now, fits });

  const recorder = createRecorder?.({ global, roots, inspector, fail, now, bytes, embedded: !!scope, sequence: () => commitSeq });

  const events = createEvents?.({ global, inspector, recorder, fail, now });

  const sites = new Map();
  let trace, invalidations = 0;
  const correlation = createTrace && allowed('react') && allowed('inspect') && allowed('press') &&
    createCorrelation?.({ inspector, roots, now, observing });
  function verified(extensions) {
    if (invalidations || !events.detailsReady() || sites.get('xhr') !== global.XMLHttpRequest ||
        !sites.has('setup') || !sites.has('hmr') || global.__RNBoxDevTools?.trace !== traceHooks) return false;
    return extensions.every(sourceReady);
  }
  function sourceReady(k) {
    if (k === 'transport') {
      const net = sites.get('network');
      return net && typeof net.send === 'function' && net.object.sendRequest === net.send &&
        (scope.platform !== 'android' || typeof net.original === 'function');
    }
    return observing() && ['renderer','press','synthetic','dom','react','refresh'].every(name => sites.has(name));
  }
  function observeSite(name,object,native) {
    if (sites.has(name)) { invalidate(); return; }
    sites.set(name, name === 'network' ? { object, send:object.sendRequest, native, original:native?.sendRequest } : object);
  }
  function invalidate() {
    // Every update invalidates the connection, even after readiness was lost.
    invalidations++;
    trace?.stop();
  }
  function guard(fn) {
    return (...args) => { try { return fn(...args); } catch {} };
  }
  const traceHooks = createTrace && Object.freeze({
    ...correlation?.hooks, site:guard(observeSite), invalidate:guard(invalidate),
    begin:guard(xhr => trace?.begin(xhr)),
    callback:guard((xhr,token,original) => trace?.callback(xhr,token,original)),
    forward:guard((fn,rid,module,method) => {
      const net = sites.get('network');
      if (net?.native === module && typeof method === 'function' && method === net.original)
        return trace?.forward(fn,rid);
    }),
    complete:guard((xhr,rid) => trace?.complete(xhr,rid)),
  });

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
          if (allowed('react')) {
            commits.push(summary);
            if (commits.length > 100) commits.shift();
          }
          if (allowed('errors')) global.__RNBoxDiagnostics?.commit(root, args[3], commitSeq);
          recorder?.commit(root, summary);
          trace?.commit(root, summary);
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
      if (!allowed(q.op)) fail('UNSUPPORTED', 'Operation disabled');
      if (q.op === 'network') return events.network(q);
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
  // Only the Metro policy is fixed. Native dictionaries may reorder their
  // keys, replace a nested grant or revoke it in place between callbacks.
  function policyCheck(expected) {
    const array = Array.isArray(expected), keys = Object.keys(expected);
    const values = keys.map(key => {
      const v = expected[key];
      return v && typeof v === 'object' ? policyCheck(v) : v;
    });
    return actual => {
      if (!actual || typeof actual !== 'object' || Array.isArray(actual) !== array ||
          Object.keys(actual).length !== keys.length) return false;
      for (let i = 0; i < keys.length; i++) {
        const field = Object.getOwnPropertyDescriptor(actual, keys[i]);
        if (!field?.enumerable || !('value' in field)) return false;
        const check = values[i];
        if (typeof check === 'function' ? !check(field.value) : check !== field.value) return false;
      }
      return true;
    };
  }
  function connect(bridge, bind) {
    if (scope) {
      const profile = scope.policy.networkInspector;
      if (connected || !bridge || bridge.version !== scope.version || bridge.platform !== scope.platform ||
          bridge.policy?.testData !== scope.policy.testData ||
          JSON.stringify(bridge.policy?.capabilities) !== JSON.stringify(scope.policy.capabilities)) return;
      connected = true;
      let network, wire;
      if (allowed('network')) {
        const matchesPolicy = profile && createPolicy && policyCheck(scope.policy);
        if (matchesPolicy && matchesPolicy(bridge.policy)) {
          try {
            const policy = createPolicy();
            const validator = createValidator?.(scope.platform,bridge.traceMeasures?.slice?.());
            if (createTrace) trace = createTrace(bridge,global.__RNBoxDevTools,now,correlation?.materialize,
              { global,profile,platform:scope.platform,validator,correlation,verified,bytes:policy.bytes });
            wire = createWire(policy, profile, validator);
            const serviceOrigin = /^https?:\/\/[^/]+/.exec(global.__RNBoxNetworkMap?.url)?.[0];
            network = createNetwork({ global, now, profile, policy, body: createBody(global, policy),
              createHistory, initiator: createStack(global, wire.location), serviceOrigin,
              trace, matches: () => bridge.version === scope.version && matchesPolicy(bridge.policy) });
          } catch {}
        }
        try { events.observeNetwork(network); } catch {}
      }
      bind({ global, bridge, allowed, observing, dispatch, events, recorder, network, wire,
        ...(traceHooks && { revision: () => global.__RNBoxDevTools?.trace === traceHooks ? invalidations : -1 }) });
      if (!allowed('owners') || typeof global.RN$registerCallableModule !== 'function') return;
    } else {
      global.__RNBoxDiagnostics?.connect(bridge);
      if (unavailable) global.__RNBoxDiagnostics?.incomplete();
      if (connected || !bridge || typeof global.RN$registerCallableModule !== 'function') return;
    }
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
        if (scope && q.op !== 'owners') fail('UNSUPPORTED', 'Unknown bridge operation');
        const result = dispatch(q);
        if (scope) delete result.route;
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
    ...(traceHooks && { trace:traceHooks }),
    observe, connect, ...events?.helpers,
  };
};
