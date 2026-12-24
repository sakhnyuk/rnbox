'use strict';

const createLocations = require('./embedded-locations.cjs');
const installDiagnostics = require('./diagnostics.cjs');
const install = require('./runtime.cjs');
const inspector = require('./fiber.cjs');
const recorder = require('./recorder.cjs');
const events = require('./events.cjs');
const createLocalNetwork = require('./network-session.cjs');

function reject(code) {
  throw { code, outcome: 'rejected' };
}

function matches(scope, other) {
  return scope && scope.runtime === other.runtime && scope.connectionId === other.connectionId;
}

function protectedField(key) {
  return /(?:^|[^a-z0-9])(?:password|passcode|passphrase|pin|otp|token|secret|credentials?|cookie|auth|authorization|bearer|signature|session|api[ _-]?key|private[ _-]?key)(?:$|[^a-z0-9])/i
    .test(key.replace(/([a-z0-9])([A-Z])/g, '$1 $2'));
}
function maskText(text) {
  return /\b(?:bearer|basic)\s+\S+|(?:password|passcode|passphrase|\bpin|\botp|token|secret|credentials?|cookie|\bauth|authorization|signature|session(?:id)?|api[_-]?key)["']?\s*[:=]|\beyJ[\w-]+\.[\w-]+\.|:\/\/[^/\s]+@/i.test(text)
    ? '[redacted]' : text;
}

module.exports = function createHandlers(global, table, createNetwork = createLocalNetwork) {
  let current, network, historyId, seq = 0, loss = 0;
  const rows = [];
  const locations = createLocations(table, () => {
    network?.invalidateMap();
    current?.onChange();
  });
  const state = { session: true, maskText, protectedField, locations, invalidateMap: locations.invalidate };
  const diagnostics = installDiagnostics(global, state);
  const runtime = install(global, inspector, recorder, events, state);
  const api = global.__RNBoxDevTools;

  function append(data) {
    if (rows.length === 256) rows.shift();
    rows.push({ ...data, seq: ++seq, at: Date.now() });
  }
  function flush() {
    if (loss) append({ code: 'JS_DROPPED', source: 'js', level: 'warning', dropped: loss });
    loss = 0;
  }
  function page({ op, since = 0, historyId: requested }) {
    if ((requested !== undefined && requested !== historyId) || since > seq) reject('STALE_CURSOR');
    flush();
    const oldest = seq - rows.length;
    const events = [];
    let nextCursor = Math.max(since, oldest);
    for (const row of rows) {
      if (row.seq <= since) continue;
      nextCursor = row.seq;
      if (op === 'errors' && row.level === 'info' && !row.recovered) continue;
      events.push(row);
      if (events.length === 100) break;
    }
    return { historyId, nextCursor, events, lost: Math.max(0, oldest - since), hasMore: nextCursor < seq };
  }

  function disconnect() {
    current = undefined;
    network?.disconnect();
    runtime.reset();
  }
  network = createNetwork?.({ global, locations, runtime });
  function installNetwork() { network?.install(); }
  function configure(event, onChange, transport) {
    if (current) disconnect();
    const binding = current = { scope: event.scope, onChange };
    historyId = event.scope.connectionId;
    network?.configure(event, () => { if (binding === current) onChange(); }, transport);
  }
  diagnostics.connect({
    lost() { loss++; },
    diagnostic(json) {
      const { source, code, fatal, recovered, message, location } = JSON.parse(json);
      const level = fatal ? 'fatal' : ['REACT_ERROR', 'JS_REJECTION', 'JS_EXCEPTION', 'HMR_ERROR', 'CONSOLE_ERROR'].includes(code)
        ? 'error' : ['REACT_WARNING', 'CONSOLE_WARNING', 'JS_COVERAGE_INCOMPLETE'].includes(code) ? 'warning' : 'info';
      flush();
      append({ source, code, level, message, location, ...(recovered && { recovered: true }) });
    },
  });
  function ready() {
    const capabilities = [], missing = [], unavailable = [];
    const result = { capabilities, missing, unavailable };
    if (locations.revision()) result.bundleRevision = locations.revision();
    for (const op of ['owners', 'react', 'profile', 'logs', 'errors', 'network']) {
      if (op === 'network') {
        const live = network?.ready();
        if (live?.networkSources && Object.values(live.networkSources).includes('ready')) {
          capabilities.push(op);
          result.networkSources = live.networkSources;
          if (live.networkInspector) result.networkInspector = live.networkInspector;
        } else (network ? unavailable : missing).push(op);
        continue;
      }
      const ok = op === 'logs' || op === 'errors' ? diagnostics.ready(op) :
        api === global.__RNBoxDevTools && runtime.observing() && ['react', 'owners', 'profile'].includes(op);
      (ok ? capabilities : unavailable).push(op);
    }
    return result;
  }
  function dispatch(command, context) {
    if (!matches(current?.scope, context)) reject('STALE_TARGET');
    if (context.signal.aborted) reject('CANCELLED');
    const { id, timeoutMs, tag } = context;
    if (!(timeoutMs > 0)) reject('TIMEOUT');
    const { op, mode } = command;
    const operation = op === 'networkInspector' ? 'network' : op;
    const live = ready();
    if (!live.capabilities.includes(operation) || (op === 'networkInspector' && !live.networkInspector)) {
      current.onChange();
      reject('UNAVAILABLE');
    }
    if (operation === 'network') return network.dispatch(command, context);
    if (op === 'logs' || op === 'errors') return page(command);
    const q = { op, id, timeoutMs };
    if (op === 'owners') q.tags = [tag];
    if (op === 'react') q.tag = tag;
    if (op === 'profile') q.mode = mode;
    try {
      const result = runtime.dispatch(q);
      if (op === 'owners') delete result.route;
      if (op === 'profile' && result.reason) result.reason = result.timing ? 'Profile limited' : 'Timing unavailable';
      return result;
    } catch (error) {
      reject(['STALE_REF', 'AMBIGUOUS', 'NOT_FOUND', 'SESSION_BUSY', 'UNSUPPORTED', 'TIMEOUT'].includes(error?.code)
        ? error.code : 'PROBE_ERROR');
    }
  }
  return {
    installNetwork, configure, ready, dispatch, disconnect,
    cancel(scope, id) { if (matches(current?.scope, scope)) network?.cancel?.(scope, id); },
    transportComplete(event) { if (matches(current?.scope, event.scope)) network?.transportComplete?.(event); },
    preparePress(event) {
      if (!matches(current?.scope, event.scope) || !ready().networkInspector?.extensions?.correlation?.measures?.includes('press'))
        reject('UNAVAILABLE');
      return network.preparePress(event);
    },
    settlePress(event) {
      if (!matches(current?.scope, event.scope) || !ready().networkInspector?.extensions?.correlation?.measures?.includes('press'))
        reject('UNAVAILABLE');
      return network.settlePress(event);
    },
  };
};
