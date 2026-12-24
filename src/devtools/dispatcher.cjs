'use strict';

// App-side only. Node validators run independently in Metro and the SDK.
const packageVersion = require('../../package.json').version;
const version = 7;
const maxBytes = 1024 * 1024;
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
const operations = ['react', 'owners', 'profile', 'network', 'logs', 'errors'];
const errors = new Set(['UNSUPPORTED', 'NOT_FOUND', 'AMBIGUOUS', 'STALE_REF', 'SESSION_BUSY', 'TIMEOUT',
  'HOST_ERROR', 'PROBE_ERROR', 'SECURE', 'UNAVAILABLE', 'STALE_TARGET', 'STALE_CURSOR', 'EXPIRED',
  'EVICTED', 'TOO_LARGE', 'CANCELLED', 'BUSY', 'INVALID_REQUEST', 'BAD_RESPONSE']);
const same = (a, b) => a && b && a.runtime === b.runtime && a.connectionId === b.connectionId;

function bounded(text, limit = maxBytes) {
  if (typeof text !== 'string' || text.length > limit) throw { code: 'TOO_LARGE' };
  let size = 0;
  for (const char of text) {
    const code = char.codePointAt(0);
    size += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
    if (size > limit) throw { code: 'TOO_LARGE' };
  }
  return text;
}

function project(command, result, ready) {
  const data = JSON.parse(bounded(JSON.stringify(result)));
  if (command.op === 'react') {
    for (const c of data.components) if (c.reason === 'Protected input') {
      for (const key of ['props', 'styles', 'hooks', 'context', 'changes']) delete c[key];
    }
  }
  if (command.op === 'profile' && data.reason) data.reason = data.timing ? 'Profile limited' : 'Timing unavailable';
  if (command.op === 'logs' || command.op === 'errors') {
    if ((command.historyId && command.historyId !== data.historyId) || data.nextCursor < (command.since || 0) ||
        data.events.some(e => e.seq <= (command.since || 0))) throw { code: 'STALE_CURSOR' };
    data.events = data.events.map(({ seq, at, code, source, level, message, location, dropped, recovered }) =>
      ({ seq, at, code, source, level, message, location, dropped, recovered }));
  }
  if (command.op === 'network') {
    for (const row of data.requests) {
      if (ready.networkSources?.[row.via] !== 'ready' || (row.revision && row.revision !== ready.bundleRevision))
        throw { code: 'STALE_TARGET' };
    }
  }
  if (command.op === 'networkInspector') {
    const mapped = data.sections?.initiator;
    if ((mapped?.source || mapped?.frames?.length) && (!ready.bundleRevision || mapped.revision !== ready.bundleRevision))
      throw { code: 'STALE_TARGET' };
  }
  return data;
}

exports.startDispatcher = function startDispatcher(bridge, handlers, projectId) {
  let disposed = false, current, runtime;
  let delivery = Promise.resolve();
  function enqueue(work) {
    delivery = delivery.then(() => !disposed && work()).catch(dispose);
  }
  function cancel(state, id) {
    const item = state.pending.get(id);
    if (!item) return;
    state.pending.delete(id);
    clearTimeout(item.timer);
    item.controller.abort();
    handlers.cancel?.(state.scope, id);
  }
  function reset() {
    const previous = current;
    current = undefined;
    if (!previous) return;
    for (const id of previous.pending.keys()) cancel(previous, id);
    previous.attempts.clear();
    handlers.disconnect();
  }
  function dispose() {
    disposed = true;
    try { reset(); } catch { /* The runtime may be tearing down. */ }
  }
  function publish(state) {
    if (state !== current || !state.configured) return;
    const ready = handlers.ready();
    const reported = [...ready.capabilities, ...ready.missing, ...ready.unavailable];
    if (reported.length !== operations.length || new Set(reported).size !== operations.length ||
        reported.some(op => !operations.includes(op))) return dispose();
    const frame = bounded(JSON.stringify({ ...ready, type: 'ready', scope: state.scope }));
    state.ready = JSON.parse(frame);
    enqueue(() => current === state && bridge.ready(frame));
    for (const [id, item] of state.pending) {
      const command = item.event.command;
      const op = command?.op === 'networkInspector' ? 'network' : command?.op;
      if (op && ready.capabilities.includes(op) && (command.op !== 'networkInspector' || ready.networkInspector)) continue;
      if (!op && ready.networkInspector?.extensions?.correlation?.ready) continue;
      cancel(state, id);
      failure(state, item.event, { code: 'STALE_TARGET' });
    }
    if (!ready.networkInspector?.extensions?.transport?.ready) state.attempts.clear();
  }
  function attempt(data) {
    return data.traceId + '/' + data.attempt;
  }
  async function transport(state, frame) {
    if (current !== state || !same(state.scope, frame.scope) || !bridge.transport ||
        !state.ready?.networkInspector?.extensions?.transport?.ready) throw { code: 'SECURE' };
    const { type, data } = frame;
    const key = attempt(data);
    const active = state.attempts.get(key);
    if (type === 'open') {
      for (const [id, attempt] of state.attempts) if (attempt.until <= Date.now()) state.attempts.delete(id);
      if (!uuid(data.traceId) || data.traceId !== state.transportTrace || !Number.isSafeInteger(data.attempt) ||
          data.attempt <= state.lastAttempt || !Number.isInteger(data.remainingMs) || data.remainingMs < 1 ||
          data.remainingMs > 300000 || active || state.attempts.size >= 256) throw { code: 'SECURE' };
      state.lastAttempt = data.attempt;
      state.attempts.set(key, { until: Date.now() + data.remainingMs });
    } else if (type === 'confirm' && active && active.rid === undefined && active.until > Date.now() &&
        Number.isSafeInteger(data.rid) && data.rid >= 0) active.rid = data.rid;
    else if (type === 'revoke') state.attempts.delete(key);
    else throw { code: 'STALE_TARGET' };
    try { await bridge.transport(bounded(JSON.stringify({ type, scope: state.scope, data }))); }
    catch { state.attempts.delete(key); throw { code: 'UNAVAILABLE' }; }
  }
  function reply(state, event, payload) {
    const { type: phase, scope, id } = event;
    const frame = { type: 'reply', phase, scope, id, ...payload };
    const limit = event.command?.op === 'networkInspector' ? 256 * 1024 : maxBytes;
    const text = bounded(JSON.stringify(frame), limit);
    enqueue(() => current === state && bridge.reply(text));
  }
  function failure(state, event, error) {
    const code = errors.has(error?.code) ? error.code : 'PROBE_ERROR';
    const cmd = event.command;
    const write = cmd && ((cmd.op === 'profile' && cmd.mode !== 'read') || (cmd.op === 'network' && cmd.mode === 'clear') ||
      (cmd.op === 'networkInspector' && !['list','get'].includes(cmd.action)));
    reply(state, event, { ok: false, code, outcome: write && error?.outcome !== 'rejected' ? 'unknown' : 'rejected' });
  }
  async function dispatch(state, e) {
    const { id, remainingMs, command, tag } = e;
    const controller = new AbortController();
    const item = { event: e, controller, timer: setTimeout(() => {
      cancel(state, id);
      failure(state, e, { code: 'TIMEOUT' });
    }, Math.min(remainingMs, e.ticket?.remainingMs ?? remainingMs)) };
    state.pending.set(id, item);
    try {
      if (e.type === 'preparePress') {
        if (!state.ready.networkInspector?.extensions?.correlation?.measures?.includes('press') ||
            !uuid(e.ticket?.nonce) || !uuid(e.ticket.actionId) || e.ticket.traceId !== state.pressTrace ||
            !Number.isInteger(e.ticket.remainingMs) || e.ticket.remainingMs <= 0 || e.ticket.remainingMs > 120000 || !Number.isInteger(tag) || tag < 1) throw { code: 'SECURE' };
        const armed = handlers.preparePress?.(e)?.armed === true;
        reply(state, e, { ok: true, result: { armed } });
        if (armed) return;
      } else {
        const op = command.op === 'networkInspector' ? 'network' : command.op;
        if (!operations.includes(op) || !state.ready.capabilities.includes(op) || 'ref' in command ||
            (command.op === 'networkInspector' && !state.ready.networkInspector) ||
            (op === 'owners' && tag === undefined) ||
            (tag !== undefined && (!['owners','react'].includes(op) || !Number.isInteger(tag) || tag < 1)))
          throw { code: 'SECURE', outcome: 'rejected' };
        const result = await handlers.dispatch(command, { ...state.scope, id, signal: controller.signal,
          timeoutMs: remainingMs, ...(tag !== undefined && { tag }) });
        if (controller.signal.aborted) return;
        if (command.op === 'networkInspector' && command.action === 'start') {
          if (result.traceId !== id) throw { code: 'BAD_RESPONSE' };
          state.lastAttempt = 0;
          state.transportTrace = command.extensions.includes('transport') ? id : undefined;
          state.pressTrace = command.extensions.includes('correlation') ? id : undefined;
        }
        if ((command.op === 'networkInspector' && ['stop', 'clear'].includes(command.action)) ||
            (command.op === 'network' && command.mode === 'clear')) {
          state.transportTrace = state.pressTrace = undefined;
          state.attempts.clear();
        }
        reply(state, e, { ok: true, result: project(command, result, state.ready) });
      }
    } catch (error) {
      if (!controller.signal.aborted) failure(state, e, error);
    }
    clearTimeout(item.timer);
    if (state.pending.get(id) === item) state.pending.delete(id);
  }
  async function handle(e) {
    if (e.scope?.runtime !== runtime) return;
    if (e.type === 'configure') {
      if (!uuid(e.scope.connectionId) || !['ios', 'android'].includes(e.platform) ||
          Object.keys(e.scope).length !== 2 || Object.keys(e).length !== 3 ||
          current?.scope.connectionId === e.scope.connectionId) return;
      reset();
      const state = current = { ...e, pending: new Map(), attempts: new Map() };
      await handlers.configure(e, () => publish(state), typeof bridge.transport === 'function' ? frame => transport(state, frame) : undefined);
      state.configured = true;
      publish(state);
      return;
    }
    const state = current;
    if (!state || !same(state.scope, e.scope)) return;
    if (e.type === 'invalidate') return reset();
    if (e.type === 'transportComplete') {
      const key = attempt(e.data);
      const active = state.attempts.get(key);
      if (active && active.rid !== undefined && active.rid === e.data.rid && active.until > Date.now()) {
        state.attempts.delete(key);
        handlers.transportComplete?.(e);
      }
      return;
    }
    if (!uuid(e.id)) return;
    if (e.type === 'cancel') return cancel(state, e.id);
    const pending = state.pending.get(e.id);
    if (e.type === 'settlePress') {
      if (pending?.event.type !== 'preparePress' || pending.event.ticket.nonce !== e.nonce) return;
      clearTimeout(pending.timer);
      state.pending.delete(e.id);
      const settled = handlers.settlePress?.(e);
      return reply(state, e, { ok: true, result: { delivered: e.nativeConfirmed === true && settled?.delivered === true } });
    }
    if (!pending && ['dispatch','preparePress'].includes(e.type) && Number.isInteger(e.remainingMs) &&
        e.remainingMs > 0 && e.remainingMs <= 120000) void dispatch(state, e).catch(dispose);
  }
  async function run() {
    const attached = JSON.parse(bounded(await bridge.attach(JSON.stringify({ version, packageVersion, projectId }))));
    if (disposed || !uuid(attached.runtime) || attached.version !== version || attached.packageVersion !== packageVersion) return;
    runtime = attached.runtime;
    while (!disposed) {
      const text = await bridge.next(runtime);
      if (!disposed) await handle(JSON.parse(bounded(text)));
    }
  }
  if (bridge && /^[a-f0-9]{64}$/.test(projectId)) void run().catch(dispose);
  return dispose;
};
