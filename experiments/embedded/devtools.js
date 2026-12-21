'use strict';

// Serialized by the project-local Metro worker into setup-env. Native keys and
// the unprojected exception object never enter this per-runtime history.
module.exports = function bind({ global, bridge, allowed, observing, dispatch, events, recorder, network, wire, revision }) {
  const diagnostics = global.__RNBoxDiagnostics;
  const historyId = bridge.runtime;
  const rows = [];
  let seq = 0, pendingLoss = 0;
  function append(data) {
    if (rows.length === 256) rows.shift();
    rows.push({ ...data, seq: ++seq, at: Date.now() });
  }
  function flushLoss() {
    if (pendingLoss) append({ code: 'JS_DROPPED', level: 'warning', source: 'js', dropped: pendingLoss });
    pendingLoss = 0;
  }
  diagnostics?.connect({
    lost() { pendingLoss = Math.min(2147483647, pendingLoss + 1); },
    diagnostic(json) {
      const { source, code, fatal, dropped, logDropped, recovered } = JSON.parse(json);
      const fault = ['REACT_ERROR', 'JS_REJECTION', 'JS_EXCEPTION', 'HMR_ERROR'].includes(code);
      flushLoss();
      const level = fatal ? 'fatal' : fault || code === 'CONSOLE_ERROR' ? 'error' :
        ['REACT_WARNING', 'CONSOLE_WARNING', 'JS_COVERAGE_INCOMPLETE'].includes(code) ? 'warning' : 'info';
      const count = (dropped || 0) + (logDropped || 0);
      append({ source, code, level, ...(count && { dropped: count }), ...(recovered && { recovered: true }) });
    },
  });
  function page({ op, since = 0, historyId: previous }) {
    if ((previous !== undefined && previous !== historyId) || since > seq) throw Error('STALE_CURSOR');
    flushLoss();
    const oldest = seq - rows.length;
    const events = [];
    let nextCursor = Math.max(oldest, since);
    for (const row of rows) {
      if (row.seq <= since) continue;
      nextCursor = row.seq;
      if (op === 'errors' && row.level === 'info' && !row.recovered) continue;
      events.push(row);
      if (events.length === 100) break;
    }
    return { historyId, events, nextCursor, lost: Math.max(0, oldest - since), hasMore: nextCursor < seq };
  }
  function ready(op) {
    if (op === 'networkInspector') return !!network && events.detailsReady();
    if (!allowed(op)) return false;
    switch (op) {
      case 'react': return observing();
      case 'profile': return !!recorder && observing();
      case 'network': return events?.ready() === true;
      case 'logs': case 'errors': return diagnostics?.ready(op) === true;
      default: return false;
    }
  }
  global.__RNBoxEmbeddedHandlers = {
    ready,
    ...(network && { inspector: Object.freeze(wire) }),
    ...(network?.readiness && { extensions: network.readiness }),
    dispatch(command, { id, timeoutMs, tag }) {
      const { op, mode } = command;
      if (!ready(op)) throw Error('UNAVAILABLE');
      if (op === 'networkInspector') {
        if (!wire.valid(command)) throw Error('INVALID_REQUEST');
        return network.command(command);
      }
      if (op === 'logs' || op === 'errors') return page(command);
      if (op === 'react' && !!command.ref !== !!tag) throw Error('STALE_REF');
      return dispatch({ id, timeoutMs, op, ...(op === 'react' ? { tag } : { mode }) });
    },
    disconnect() { network?.disconnect(); recorder?.disconnect(); },
  };
  if (network?.press) {
    // The generated entry takes this binding once during module initialization.
    // Keep capture lifetime and HMR state inside the one-shot probe binding.
    let take = { press: network.press, hasDetails: network.hasDetails, revision };
    Object.defineProperty(global.__RNBoxEmbeddedHandlers, 'takePress', {
      configurable:true,
      value() {
        const binding = take;
        take = undefined;
        delete global.__RNBoxEmbeddedHandlers.takePress;
        return binding;
      },
    });
  }
};
