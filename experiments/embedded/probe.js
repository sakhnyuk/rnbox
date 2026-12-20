// Debug entry. Native constants are scoped to this runtime and never bundled into JS.
const { NativeModules, AppState, Platform } = require('react-native');
const bridge = NativeModules.RNBoxDevToolsBridge;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUUID = (value) => typeof value === 'string' && uuid.test(value);
const positive = (n) => Number.isInteger(n) && n > 0 && n <= 2147483647;
const fields = (o, keys) =>
  !!o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every((k) => keys.includes(k));
const failures = [
  'UNSUPPORTED',
  'NO_ROOT',
  'AMBIGUOUS_ROOT',
  'NOT_ACTIONABLE',
  'NOT_FOUND',
  'AMBIGUOUS',
  'STALE_REF',
  'STALE_CURSOR',
  'SECURE',
  'BUSY',
  'SESSION_BUSY',
  'DISCONNECTED',
  'TIMEOUT',
  'HOST_ERROR',
  'UNAVAILABLE',
];
const fail = (code) => {
  throw new Error(code);
};
const legacy = bridge && bridge.version === undefined && Platform.OS === 'android';
const hooks = () => globalThis.__RNBoxEmbeddedHandlers;
const v4 = bridge?.version === 4;
const v3 = bridge?.version === 3 || v4;
const binding = v4 ? hooks()?.takePress?.() : undefined;
const press = binding?.press;
const inspector = v3 ? hooks()?.inspector : undefined;
const inspectorErrors = ['INVALID_REQUEST', 'UNSUPPORTED', 'UNAVAILABLE', 'SESSION_BUSY', 'STALE_REF',
  'STALE_CURSOR', 'SECURE', 'NOT_FOUND', 'EVICTED', 'EXPIRED', 'TOO_LARGE', 'BAD_RESPONSE'];
const native = ['inspect', 'press', 'fill', 'owners'];
const implemented = (op) =>
  native.includes(op)
    ? bridge.capabilities.includes(op) &&
      typeof bridge.execute === 'function' &&
      (op !== 'owners' || typeof bridge.owners === 'function')
    : typeof hooks()?.dispatch === 'function' && typeof hooks()?.ready === 'function';
function ready(op) {
  try {
    return implemented(op) && hooks().ready(op) === true;
  } catch {
    return false;
  }
}

function validTicket(t, id, ms) {
  return fields(t, ['captureId', 'generation', 'actionId', 'nonce', 'remainingMs']) &&
    isUUID(t.captureId) && isUUID(t.actionId) && isUUID(t.nonce) &&
    new Set([t.captureId, t.actionId, t.nonce]).size === 3 && t.nonce !== id && t.actionId !== id &&
    Number.isSafeInteger(t.generation) && t.generation > 0 && positive(t.remainingMs) && t.remainingMs <= ms;
}
function valid(q, id, ms) {
  if (!q || typeof q !== 'object') return false;
  const { op, ref } = q;
  if (op === 'networkInspector') return inspector?.valid(q) === true;
  if (op === 'inspect') return fields(q, ['op']);
  if (op === 'logs' || op === 'errors')
    return (
      fields(q, ['op', 'since', 'historyId']) &&
      (q.since === undefined || (Number.isSafeInteger(q.since) && q.since >= 0)) &&
      (q.historyId === undefined || isUUID(q.historyId))
    );
  if (op === 'profile' || op === 'network')
    return (
      fields(q, ['op', 'mode']) && (op === 'profile' ? ['start', 'read', 'stop'] : ['read', 'clear']).includes(q.mode)
    );
  if (op === 'react' && ref === undefined) return fields(q, ['op']);
  return (
    ['press', 'fill', 'owners', 'react'].includes(op) &&
    fields(q, op === 'fill' ? ['op', 'ref', 'value'] : v4 && op === 'press' ? ['op','ref','ticket'] : ['op','ref']) &&
    (q.ticket === undefined || validTicket(q.ticket,id,ms)) &&
    (op !== 'fill' || (typeof q.value === 'string' && q.value.length <= 2048)) &&
    fields(ref, legacy ? ['runtime', 'element', 'testID', 'tag'] : ['runtime', 'root', 'element', 'testID', 'tag']) &&
    isUUID(ref.runtime) &&
    isUUID(ref.element) &&
    (legacy || isUUID(ref.root)) &&
    typeof ref.testID === 'string' &&
    /\S/.test(ref.testID) &&
    ref.testID.length <= 256 &&
    (ref.tag === undefined ? !legacy : positive(ref.tag))
  );
}
function deadline(p, ms) {
  let timer;
  return Promise.race([
    p,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('TIMEOUT')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
async function owners(tag, id, ms) {
  const raw = legacy ? bridge.owners(tag) : bridge.owners(tag, id, ms);
  const r = JSON.parse(await deadline(raw, ms));
  if (r.id !== (legacy ? 'probe' : id)) fail('BAD_RESPONSE');
  if (r.ok !== true) fail(r.code);
  if (tag === 0) {
    if (r.result?.owners?.length !== 0) fail('BAD_RESPONSE');
    return;
  }
  const chain = r.result?.owners?.[0];
  if (r.result.owners.length !== 1 || chain?.tag !== tag || !Array.isArray(chain.components)) fail('BAD_RESPONSE');
  const components = chain.components.map(({ name, source }) => {
    if (source && /^(?:\/|\w+:)|(?:^|\/)\.\.(?:\/|$)|[\\?#]/.test(source.file)) fail('BAD_RESPONSE');
    return { name, source: source && { file: source.file, line: source.line, column: source.column } };
  });
  return { commitSeq: r.result.commitSeq, omitted: r.result.omitted, owners: [{ tag, components }] };
}
// Handlers only return projected DTOs. Fail closed if a producer accidentally
// includes raw console arguments, XHR metadata outside the contract or accessors.
const metadata = new Set([
  'source',
  'file',
  'line',
  'column',
  'id',
  'seq',
  'at',
  'ms',
  'durationMs',
  'name',
  'reason',
  'omitted',
  'dropped',
  'method',
  'state',
  'status',
  'requests',
  'pendingRequests',
  'actionId',
  'historyId',
  'nextCursor',
  'hasMore',
  'lost',
  'events',
  'code',
  'level',
  'location',
  'recovered',
  'commitSeq',
  'components',
  'parentId',
  'fabricTag',
  'props',
  'styles',
  'hooks',
  'context',
  'value',
  'before',
  'after',
  'changes',
  'baseline',
  'commits',
  'active',
  'timing',
  'inclusiveMs',
  'selfMs',
  'scanMs',
  'top',
  'renders',
  'samples',
  'firstSeq',
  'lastSeq',
]);
// Profile rows accept only attribution metadata. In particular, value and
// changes are valid for React inspection but must never enter a recording.
const profileFields = {
  profile: new Set([
    'source',
    'active',
    'timing',
    'commits',
    'inclusiveMs',
    'scanMs',
    'dropped',
    'omitted',
    'reason',
    'top',
    'samples',
    'firstSeq',
    'lastSeq',
    'dispatches',
    'dispatchDropped',
    'topOmitted',
  ]),
  top: new Set(['name', 'source', 'renders', 'inclusiveMs', 'selfMs']),
  samples: new Set(['seq', 'ms', 'durationMs', 'components']),
  components: new Set(['id', 'name', 'source']),
  dispatches: new Set(['ms', 'source', 'afterCommitSeq']),
  source: new Set(['file', 'line', 'column']),
};
const rowLimits = { top: 10, samples: 100, components: 40, dispatches: 200 };
function safeResult(result, op) {
  let remaining = 50000;
  function check(value, depth, key) {
    if (--remaining < 0 || depth > 8) fail('BAD_RESPONSE');
    if (value == null || typeof value === 'number' || typeof value === 'boolean') return;
    if (typeof value === 'string') {
      if (op === 'profile') {
        if (key === 'source' && (depth !== 1 || value !== 'react')) fail('BAD_RESPONSE');
        if (key === 'name' && /^(?:\/|\w+:)|\\/.test(value)) fail('BAD_RESPONSE');
        if (!['name', 'file', 'reason', 'source'].includes(key)) fail('BAD_RESPONSE');
      }
      if (value.length > 512 || /[\0\r\n]|:\/\//.test(value)) fail('BAD_RESPONSE');
      if (key === 'file' && /^(?:\/|\w+:)|(?:^|\/)\.\.(?:\/|$)|[\\?#]/.test(value)) fail('BAD_RESPONSE');
      if (
        ['value', 'before', 'after'].includes(key) &&
        !/^(?:null|true|false|\[(?:redacted|absent|object|function|symbol|bigint|undefined)\]|#[a-f\d]{3,8}|row|column|center|stretch|flex-start|flex-end|absolute|relative|none|flex|bold|normal)$/i.test(
          value,
        ) &&
        !(Number.isFinite(Number(value)) && String(Number(value)) === value)
      )
        fail('BAD_RESPONSE');
      return;
    }
    if (typeof value !== 'object') fail('BAD_RESPONSE');
    const array = Array.isArray(value);
    const profile = op === 'profile';
    const allowed = profile ? profileFields[key] : metadata;
    if (profile && (!allowed || (array && (!rowLimits[key] || value.length > rowLimits[key])))) fail('BAD_RESPONSE');
    for (const field of Object.keys(value)) {
      if (array ? !/^\d+$/.test(field) : !allowed.has(field)) fail('BAD_RESPONSE');
      const d = Object.getOwnPropertyDescriptor(value, field);
      if (!d || !('value' in d)) fail('BAD_RESPONSE');
      check(d.value, depth + 1, array ? key : field);
    }
  }
  check(result, 0, op);
  return result;
}
async function execute(q, id, ms) {
  const { op, ref, value } = q;
  if (ref && ref.runtime !== bridge.runtime) fail('STALE_REF');
  if (op === 'inspect') {
    const nodes = JSON.parse(await bridge.execute(op, '', ''));
    if (!Array.isArray(nodes) || nodes.length > 10000) fail('BAD_RESPONSE');
    if (!legacy)
      for (const n of nodes) {
        if (
          !fields(n, ['root', 'element', 'type', 'testID', 'tag', 'text', 'value', 'secure', 'enabled', 'visibility'])
        )
          fail('BAD_RESPONSE');
        if (n.secure || !bridge.policy.testData) {
          delete n.text;
          delete n.value;
        }
      }
    return { nodes, appState: AppState.currentState ?? null };
  }
  let tag;
  if (ref) {
    const armed = q.ticket && press?.(q.ticket, ref);
    if (q.ticket && !armed) fail('STALE_REF');
    let result;
    try {
      result = await bridge.execute(op, JSON.stringify(ref), armed?.value ?? value ?? '');
      if (armed) {
        const data = JSON.parse(result);
        const keys = ['method','handlerDelivered','changeObserved','nativeConfirmed'];
        if (!fields(data,keys) || !['native','js'].includes(data.method) ||
            !keys.slice(1).every(key => ['yes','no','unknown'].includes(data[key]))) fail('BAD_RESPONSE');
        const { method, changeObserved, nativeConfirmed } = data;
        const delivered = armed.settle(method === 'native' && nativeConfirmed === 'yes');
        return { method, handlerDelivered: delivered ? 'yes' : 'unknown', changeObserved, nativeConfirmed,
          actionId: q.ticket.actionId };
      }
    } catch (error) {
      armed?.settle(false);
      throw error;
    }
    if (op === 'press' || op === 'fill') {
      if (legacy) return result;
      const { method, handlerDelivered, changeObserved, nativeConfirmed } = JSON.parse(result);
      return { method, handlerDelivered, changeObserved, nativeConfirmed };
    }
    if (!positive(result) || result !== ref.tag) fail('STALE_REF');
    tag = result;
    if (op === 'owners') return owners(tag, id, ms);
  }
  if (!ready(op)) fail('UNAVAILABLE');
  return safeResult(await hooks().dispatch(q, { id, timeoutMs: ms, ...(tag && { tag }) }), op);
}

async function available(previous = []) {
  if (legacy) return ['inspect', 'press', 'fill', 'owners'];
  const caps = [];
  for (const op of bridge.policy.capabilities) {
    if (!implemented(op)) continue;
    if (native.includes(op)) {
      if (op === 'owners') {
        if (
          !globalThis.__RNBoxDevTools ||
          typeof globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__?.onCommitFiberRoot !== 'function'
        )
          continue;
        if (!previous.includes(op)) {
          try {
            await owners(0, 'ready-' + Date.now(), 1000);
          } catch {
            continue;
          }
        }
      }
    } else if (!ready(op)) continue;
    caps.push(op);
  }
  return caps;
}
// Reserve the LF appended by the Unix transport. JSON.stringify escapes lone
// surrogates, so every high surrogate left in the frame starts a UTF-8 pair.
function fitsFrame(frame, limit) {
  if (frame.length * 3 <= limit) return true;
  let bytes = frame.length;
  for (let i = 0; i < frame.length && bytes <= limit; i++) {
    const c = frame.charCodeAt(i);
    if (c < 128) continue;
    bytes += c < 2048 ? 1 : 2;
    if (c >= 0xd800 && c <= 0xdbff) i++;
  }
  return bytes <= limit;
}

let busy = false;
function connect() {
  const socket = new WebSocket('ws://127.0.0.1:' + bridge.port + '/embedded', null, {
    headers: { Origin: 'rnbox://embedded', Authorization: 'Bearer ' + bridge.token },
  });
  const liveInspector = () => !!inspector && hooks()?.inspector === inspector && ready('networkInspector');
  let announced = false, closed = false, extensions;
  const readiness = () => v4 && liveInspector() ? hooks().extensions?.() : undefined;
  const endpoint = v4 && hooks();
  const { extensions: readExtensions, ready: checkReady, dispatch, disconnect } = endpoint || {};
  const revision = binding?.revision();
  let deferred;
  function changedExtensions() {
    if (hooks() !== endpoint || endpoint?.extensions !== readExtensions || endpoint?.ready !== checkReady ||
        endpoint?.dispatch !== dispatch || endpoint?.disconnect !== disconnect ||
        bridge !== NativeModules.RNBoxDevToolsBridge || binding?.revision() !== revision) return true;
    const next = readiness();
    const previous = deferred ?? extensions;
    if (JSON.stringify(next) === JSON.stringify(previous)) return !!deferred && !binding.hasDetails();
    // A first use of Pressability can install the last missing Fabric site.
    // Keep the original hello as the ceiling until the last ref expires.
    if (!announced || !previous || !next || !binding?.hasDetails() ||
        Object.keys(next).length !== Object.keys(previous).length) return true;
    for (const key of Object.keys(previous)) {
      const before = previous[key], after = next[key];
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      if (before.ready !== false || before.reason !== 'unsupported' || after?.ready !== true) return true;
    }
    deferred = next;
    return false;
  }
  let caps,
    checking = false,
    retry;
  const send = (data, op) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    const frame = JSON.stringify(data);
    if (op === 'profile' && !fitsFrame(frame, 1024 * 1024 - 1)) fail('BAD_RESPONSE');
    if (op === 'networkInspector' && !fitsFrame(frame, 256 * 1024 - 1)) fail('TOO_LARGE');
    if (frame.length > 1024 * 1024) return socket.close();
    socket.send(frame);
  };
  async function refresh() {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (!busy) {
      const next = await available(caps);
      if (!busy && !closed && socket.readyState === WebSocket.OPEN &&
          (next.join() !== caps.join() || announced !== liveInspector() || (v4 && changedExtensions())))
        return socket.close();
    }
    if (socket.readyState === WebSocket.OPEN) retry = setTimeout(refresh, 1500);
  }
  socket.onmessage = async ({ data }) => {
    if (v3 && (closed || socket.readyState !== WebSocket.OPEN)) return;
    let request;
    try {
      if (typeof data !== 'string' || data.length > 16384) return socket.close();
      request = JSON.parse(data);
    } catch {
      return socket.close();
    }
    if (!caps) {
      if (
        checking ||
        request?.serverToken !== bridge.serverToken ||
        !fields(request, legacy ? ['serverToken'] : ['serverToken', 'version']) ||
        (legacy ? request.version !== undefined : request.version !== bridge.version)
      )
        return socket.close();
      checking = true;
      caps = await available();
      const base = { runtime: bridge.runtime, platform: Platform.OS, capabilities: caps };
      if (legacy) return send({ ...base, version: 1 });
      if (closed) return;
      announced = caps.includes('network') && liveInspector();
      extensions = readiness();
      send({
        ...base,
        version: bridge.version,
        ...(announced && { networkInspector: {
          policy: bridge.policy.networkInspector.name, fields: inspector.fields, ...(v4 && { extensions }),
        } }),
        installationId: bridge.installationId,
        policy: bridge.policy,
        unavailable: bridge.policy.capabilities.filter((op) => implemented(op) && !caps.includes(op)),
      });
      if (bridge.policy.capabilities.some((op) => !['inspect', 'press', 'fill'].includes(op)))
        retry = setTimeout(refresh, 1500);
      return;
    }
    if (!isUUID(request?.id)) return socket.close();
    const { id, ...body } = request;
    const q = legacy ? body : request.command;
    const ms = legacy ? 5000 : request.timeoutMs;
    const reject = (code, outcome = 'rejected') => send({ id, ok: false, code, ...(!legacy && { outcome }) });
    const details = q?.op === 'networkInspector';
    if (details && !announced) return reject('UNSUPPORTED');
    if ((!legacy && !fields(body, ['command', 'timeoutMs'])) || !positive(ms) || ms > 120000 || !valid(q,id,ms))
      return reject(legacy ? 'UNSUPPORTED' : 'INVALID_REQUEST');
    if (details ? !liveInspector() : !caps.includes(q.op)) return reject('UNSUPPORTED');
    if (v4 && details) {
      const requested = q.action === 'start' ? q.extensions : q.selection?.include;
      if (requested?.some(k => (k === 'transport' || k === 'correlation') && !extensions?.[k]?.ready))
        return reject('UNSUPPORTED');
    }
    if (q.ticket && (!announced || !extensions?.correlation?.ready || !liveInspector() ||
        !caps.includes('react') || !caps.includes('inspect'))) return reject('UNSUPPORTED');
    if (busy) return reject('BUSY');
    busy = true;
    try {
      // Validate and serialize a short inspector read in the same turn. Never
      // await a producer's thenable or leave a mutable DTO between checks.
      const result = details ? hooks().dispatch(q, { id, timeoutMs: ms }) : await execute(q, id, ms);
      if (details && !inspector.safe(q, result)) fail('BAD_RESPONSE');
      if (!v3 || !closed) send({ id, ok: true, result }, q.op);
    } catch (e) {
      if (details) {
        const code = inspectorErrors.find(c => c === e?.message) ?? 'PROBE_ERROR';
        const unknown = ['start', 'clear', 'stop'].includes(q.action) && ['BAD_RESPONSE', 'PROBE_ERROR', 'TOO_LARGE'].includes(code);
        return reject(code, unknown ? 'unknown' : 'rejected');
      }
      if (q.op === 'profile' && e?.message === 'BAD_RESPONSE')
        return reject('BAD_RESPONSE', q.mode === 'read' ? 'rejected' : 'unknown');
      const code = failures.find((c) => c === e?.code || c === e?.message) ?? 'PROBE_ERROR';
      if (!legacy && ['UNSUPPORTED', 'UNAVAILABLE'].includes(code)) {
        caps = caps.filter((op) => op !== q.op);
        reject(code);
        socket.close();
        return;
      }
      reject(code, ['TIMEOUT', 'DISCONNECTED', 'HOST_ERROR', 'PROBE_ERROR'].includes(code) ? 'unknown' : 'rejected');
    } finally {
      busy = false;
    }
  };
  socket.onclose = () => {
    if (closed) return;
    closed = true;
    clearTimeout(retry);
    setTimeout(connect, 1000);
    if (!legacy) {
      try {
        if (v4) disconnect?.();
        else hooks()?.disconnect?.();
      } catch {}
    }
  };
}

if (
  bridge &&
  !globalThis.__rnboxRelayConnected &&
  (legacy ||
    ((bridge.version === 2 || (v3 && bridge.policy?.networkInspector && bridge.policy.capabilities?.includes('network'))) &&
      bridge.platform === Platform.OS &&
      isUUID(bridge.installationId) &&
      bridge.policy &&
      Array.isArray(bridge.policy.capabilities) &&
      Array.isArray(bridge.capabilities))) &&
  bridge.token &&
  bridge.serverToken &&
  bridge.port
) {
  globalThis.__rnboxRelayConnected = true;
  connect();
}
