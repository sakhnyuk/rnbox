'use strict';

// Serialized into setup-env. Every queue, budget and refresh belongs to one Hermes.
module.exports = function installDiagnostics(global, scope) {
  const installed = new Map();
  if (global.__RNBoxDiagnostics) return global.__RNBoxDiagnostics;
  const bundleId = global.__RNBoxBundleId;
  const validId = id => typeof id === 'string' && /^[0-9a-f]{16}$/.test(id);
  const queue = [];
  let bridge, connected = false, sending = false, dropped = 0, inConsole = false;
  let start = 0, logs = 0, warnings = 0, events = 0, skippedLogs = 0;
  let mounted = false, refresh, pending, failed = false;
  // A successful refresh of another module cannot resolve a render fault.
  // Only a single unambiguous module in both deltas can supply this evidence.
  let updatedModule, failedModule;
  function safe(fn) {
    try { return fn(); } catch { /* Observation never replaces a handler or throws into RN. */ }
  }
  function lost(signal) {
    if (scope && bridge) { bridge.lost(); return; }
    if (signal.code === 'CONSOLE_LOG') skippedLogs = Math.min(2147483647, skippedLogs + 1);
    else dropped = Math.min(2147483647, dropped + 1);
  }
  function emit(signal) {
    if (sending || (connected && !bridge)) return;
    const now = Date.now();
    if (now - start >= 1000 || now < start) { start = now; logs = warnings = events = 0; }
    if (signal.code === 'CONSOLE_LOG') {
      if (++logs > 12) return lost(signal);
    } else if (signal.source === 'console' || signal.code === 'REACT_WARNING') {
      if (++warnings > 12) return lost(signal);
    } else if (++events > 48) return lost(signal);
    if ((scope?.session && signal.code === 'CONSOLE_LOG') || signal.code === 'REACT_WARNING' || signal.code === 'CONSOLE_ERROR' || signal.code === 'CONSOLE_WARNING') {
      // Skip emit, the observer callback, safe and the console wrapper.
      Object.assign(signal, stackOf(new Error(), 4));
    }
    if (!connected) {
      if (queue.length === 32) lost(queue.shift());
      queue.push(signal);
      return;
    }
    send(signal);
  }
  function send(signal) {
    sending = true;
    try {
      if (dropped) signal.dropped = dropped;
      if (signal.code === 'CONSOLE_LOG' && skippedLogs) signal.logDropped = skippedLogs;
      const json = JSON.stringify(signal);
      if (json.length > 4096) return lost(signal);
      bridge.diagnostic(json);
      if (signal.code === 'CONSOLE_LOG') skippedLogs = 0;
      dropped = 0;
    } catch { lost(signal); } finally { sending = false; }
  }
  function location(stack) {
    if (!Array.isArray(stack)) return {};
    if (scope?.session) {
      const lines = stack.slice(0, 48).flatMap(frame => typeof frame?.file === 'string' &&
        Number.isInteger(frame.lineNumber) && Number.isInteger(frame.column) ?
        ['    at ' + frame.file + ':' + frame.lineNumber + ':' + (frame.column + 1)] : []);
      const { source } = scope.locations.lookup(scope.locations.revision(), '\n' + lines.join('\n'));
      return source ? { location: source } : {};
    }
    let version;
    const frames = [];
    for (let i = 0; i < Math.min(64, stack.length); i++) {
      const { file, lineNumber: line, column } = stack[i] || {};
      if (typeof file !== 'string' || file.length > 2048 ||
          !Number.isInteger(line) || line < 1 || line > 2147483647 ||
          !Number.isInteger(column) || column < 0 || column > 2147483647) continue;
      const hmr = /#rnbox=([a-f0-9]{24})$/.exec(file);
      const main = /^http:\/\/(?:127\.0\.0\.1|10\.0\.2\.2):\d+\/index\.bundle(?:\?|\/\/&|$)/.test(file);
      const id = hmr?.[1] ?? (main && validId(bundleId) && !file.includes('modulesOnly=true') ? bundleId : undefined);
      // Framework helpers from the main bundle can precede an updated caller.
      // A signal may reference only one map. Never mix different revisions.
      if (hmr && version === bundleId) {
        frames.length = 0;
        version = undefined;
      }
      if (!id || frames.length === 8 || (version && version !== id)) continue;
      version = id;
      frames.push({ line, column });
    }
    return frames.length ? {bundleId: version, frames} : {};
  }
  let reporting = false, rejection;
  function stackOf(error, internal = 0) {
    return safe(() => {
      const value = internal ? error.stack : Object.getOwnPropertyDescriptor(error, 'stack')?.value;
      if (typeof value !== 'string') return;
      const frames = [];
      for (const text of value.slice(0, 16384).split('\n', 64).slice(internal ? internal + 1 : 0)) {
        const hit = /^    at .+? \((http:\/\/[^()\s]+):(\d+):(\d+)\)$/.exec(text);
        if (hit) frames.push({file: hit[1], lineNumber: Number(hit[2]), column: Number(hit[3]) - 1});
      }
      return location(frames);
    });
  }
  function exception(data, component = false) {
    if (reporting || inConsole || sending) return;
    if (Array.isArray(data.stack) && data.stack.slice(0, 8).some(frame => frame?.methodName === 'showCompileError')) return;
    failed = true;
    pending = undefined;
    const react = component || data.isComponentError === true;
    if (scope && react && refresh) failedModule = updatedModule;
    const isRejection = !!rejection || (typeof data.message === 'string' &&
      /^(?:Error: )?Uncaught \(in promise, id: \d+\)/.test(data.message.slice(0, 96)));
    emit({
      ...(scope?.session && typeof data.message === 'string' && { message: scope.maskText(data.message.slice(0, 2048)) }),
      source: react ? 'react' : 'js',
      code: react ? 'REACT_ERROR' : isRejection ? 'JS_REJECTION' : 'JS_EXCEPTION',
      stage: react ? 'render' : 'runtime', fatal: data.isFatal === true,
      ...(rejection?.frames ? rejection : location(data.stack)),
    });
  }
  const listening = safe(() => {
    if (typeof global.RN$registerExceptionListener !== 'function') return false;
    global.RN$registerExceptionListener(data => safe(() => exception(data)));
    return true;
  });
  function incomplete() {
    emit({source: 'js', code: 'JS_COVERAGE_INCOMPLETE', stage: 'runtime'});
  }
  function observeConsole(method, code) {
    const original = global.console?.[method];
    if (typeof original !== 'function') return;
    global.console[method] = function (...args) {
      if (reporting || inConsole || sending || safe(() => global.RN$inExceptionHandler?.())) return original.apply(this, args);
      inConsole = true;
      try {
        safe(() => {
          const message = typeof args[0] === 'string' ? args[0].slice(0, 256) : '';
          const warning = method !== 'log' && /^(?:Warning: |Each child in a list|Invalid hook call|Cannot update a component|React has detected|Encountered two children|A props object containing|The result of getSnapshot)/.test(message);
          const signal = warning ? {source: 'react', code: 'REACT_WARNING', stage: 'render'} :
            {source: 'console', code, stage: 'runtime'};
          if (scope?.session) {
            const text = args.slice(0, 16).filter(v => ['string', 'boolean', 'number'].includes(typeof v))
              .map(v => String(v).slice(0, 2048)).join(' ').slice(0, 2048);
            if (text) signal.message = scope.maskText(text);
          }
          emit(signal);
        });
        return original.apply(this, args);
      } finally { inConsole = false; }
    };
    if (scope) installed.set(method, global.console[method]);
  }
  function connect(channel) {
    if (connected) return;
    connected = true;
    if (typeof channel?.diagnostic !== 'function') { queue.length = 0; return; }
    bridge = channel;
    for (const signal of queue.splice(0)) send(signal);
    if (!scope && (!listening || !validId(bundleId))) incomplete();
    safe(() => observeConsole('error', 'CONSOLE_ERROR'));
    safe(() => observeConsole('warn', 'CONSOLE_WARNING'));
    safe(() => observeConsole('log', 'CONSOLE_LOG'));
  }
  // React DevTools may replace console methods asynchronously on reload.
  // Finalize once at the first handshake, then report subsequent source loss.
  // inConsole keeps a retained wrapper in the chain from duplicating a row.
  let finalized = false;
  function ready(op) {
    if (op === 'errors') return listening === true;
    if (!finalized) {
      finalized = true;
      for (const [method, fn] of installed) {
        if (global.console?.[method] !== fn) safe(() => observeConsole(method,
          method === 'warn' ? 'CONSOLE_WARNING' : method === 'log' ? 'CONSOLE_LOG' : 'CONSOLE_ERROR'));
      }
    }
    return installed.size === 3 && Array.from(installed).every(([key, fn]) => global.console?.[key] === fn);
  }
  // DidCapture is transient. A later refresh of an unrelated component
  // can leave the same error boundary mounted with its old fallback.
  let boundaries;
  function retainsFallback(current) {
    if (!boundaries) return false;
    const stack = [current];
    for (let count = 0; stack.length; count++) {
      const fiber = stack.pop();
      if (count >= 20000 || boundaries.has(fiber.stateNode)) return true;
      if (fiber.child) stack.push(fiber.child);
      if (fiber.sibling) stack.push(fiber.sibling);
    }
    return false;
  }
  function commit(root, didError, commitSeq) {
    if (mounted && !refresh) return;
    const current = root.current;
    // React 19 DidCapture in a nested boundary also rules out successful recovery.
    if (didError !== false || !current.child || ((current.flags | current.subtreeFlags) & 128)) {
      if (refresh) failed = true;
      return;
    }
    if (refresh) {
      if (retainsFallback(current)) failed = true;
      else refresh.commitSeq = commitSeq;
      return;
    }
    if (!failed) {
      mounted = true;
      emit({source: 'react', code: 'REACT_COMMIT', stage: 'render', commitSeq});
    }
  }
  function hmrError() {
    pending = undefined;
    failed = true;
    emit({source: 'hmr', code: 'HMR_ERROR', stage: 'hmr'});
  }
  function applied(update) {
    if (failed || !validId(update.revisionId) || (!update.added.length && !update.modified.length)) return;
    if (scope && update.modified.length + update.added.length === 1) {
      const id = (update.modified[0] ?? update.added[0])?.module?.[0];
      if (Number.isInteger(id) && id >= 0) updatedModule = id;
    }
    pending = update.revisionId;
    emit({source: 'hmr', code: 'HMR_APPLIED', stage: 'hmr', revisionId: pending});
  }
  const api = {
    ready,
    ...(scope?.session && { reset() {
      boundaries = refresh = pending = updatedModule = failedModule = rejection = undefined;
      failed = mounted = false;
      start = logs = warnings = events = skippedLogs = dropped = 0;
    } }),
    connect: channel => safe(() => connect(channel)),
    commit: (...args) => safe(() => commit(...args)),
    incomplete: () => safe(incomplete),
    boundary(instance) {
      if (instance && typeof instance === 'object') {
        if (!boundaries) boundaries = new WeakSet();
        boundaries.add(instance);
      }
    },
    beginRejection(reason) { rejection = stackOf(reason) || {}; },
    endRejection() { rejection = undefined; },
    // ExceptionsManager reaches this branch only if RN$handleException
    // declined the exception. Its subsequent console.error is an echo.
    report(data, error) {
      safe(() => exception(data, Object.getOwnPropertyDescriptor(error, 'isComponentError')?.value === true));
      reporting = true;
    },
    reported() { reporting = false; },
    hmrError: () => safe(hmrError),
    // Preserve the version in the script origin even for a retained callback
    // from an earlier update. A merged delta may lack a map for this key.
    module(item, revision) {
      const id = item.module[0];
      if (!validId(revision) || !Number.isInteger(id) || id < 0 || id > 0xffffffff) return item;
      const sourceURL = item.sourceURL + '#rnbox=' + revision + id.toString(16).padStart(8, '0');
      // Hermes prefers Metro's trailing directive over the URL passed to inject.
      // Keep module code and map offsets intact, including any user directives.
      const code = item.module[1];
      const trailer = '\n//# sourceURL=' + item.sourceURL + '\n';
      if (typeof code !== 'string' || !code.endsWith(trailer)) return {...item, sourceURL};
      return {...item, sourceURL, module: [id, code.slice(0, -trailer.length) + '\n//# sourceURL=' + sourceURL + '\n']};
    },
    beginUpdate() { pending = undefined; updatedModule = undefined; failed = false; },
    applied: update => safe(() => applied(update)),
    beginRefresh() { refresh = pending ? {revisionId: pending} : undefined; pending = undefined; },
    endRefresh(ok) {
      const done = refresh;
      refresh = undefined;
      if (ok && !failed && done?.commitSeq) {
        mounted = true;
        boundaries = undefined;
        const recovered = scope && failedModule !== undefined && failedModule === updatedModule;
        if (recovered) failedModule = undefined;
        safe(() => emit({source: 'react', code: 'REACT_COMMIT', stage: 'render', ...done,
          ...(recovered && { recovered: true })}));
      }
    },
  };
  global.__RNBoxDiagnostics = api;
  return api;
};
