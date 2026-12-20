'use strict';

// Closed Hermes projection of the supported subset of the v4 trace schemas.
// Control responses have already been parsed from JSON. The WebSocket boundary
// additionally checks own data descriptors before calling these predicates.
module.exports = function traceWire(platform, measures) {
  const reasons = ['notObserved', 'notApplicable', 'reused', 'cache', 'unsupported', 'ambiguous',
    'clockInvalid', 'dropped', 'cancelled', 'timeout', 'policy', 'contextLost', 'missingHandler', 'conflict',
    'stale', 'interrupted', 'disabled', 'unavailable'];
  const intervals = {
    okhttp: {
      dns: ['dnsStart/dnsEnd'], connect: ['connectStart/connectEnd', 'connectStart/connectFailed'],
      tls: ['secureConnectStart/secureConnectEnd'],
      send: ['requestHeadersStart/requestBodyEnd', 'requestHeadersStart/requestHeadersEnd'],
      waitForHeaders: ['requestBodyEnd/responseHeadersStart', 'requestHeadersEnd/responseHeadersStart'],
      headers: ['responseHeadersStart/responseHeadersEnd'], bodyRead: ['responseBodyStart/responseBodyEnd'],
    },
    urlSession: {
      dns: ['domainLookupStartDate/domainLookupEndDate'], connect: ['connectStartDate/connectEndDate'],
      tls: ['secureConnectionStartDate/secureConnectionEndDate'], send: ['requestStartDate/requestEndDate'],
      waitForResponse: ['requestEndDate/responseStartDate'], response: ['responseStartDate/responseEndDate'],
    },
  };
  const sizes = {
    okhttp: { requestBody: 'requestBodyEnd', responseBody: 'responseBodyEnd' },
    urlSession: { requestBody: 'countOfRequestBodyBytesSent', responseBody: 'countOfResponseBodyBytesReceived',
      responseDecoded: 'countOfResponseBodyBytesAfterDecoding', requestHeaders: 'countOfRequestHeaderBytesSent',
      responseHeaders: 'countOfResponseHeaderBytesReceived' },
  };
  const names = ['correlation', 'transport'];
  const extensions = a => Array.isArray(a) && a.length && a.length <= 2 &&
    new Set(a).size === a.length && a.every(k => names.includes(k));
  const count = n => Number.isSafeInteger(n) && n >= 0;
  const time = n => Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER;
  const exact = (o, keys) => !!o && typeof o === 'object' && !Array.isArray(o) &&
    Object.keys(o).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(o, k));
  const list = (a, max) => Array.isArray(a) && a.length <= max;
  const source = platform === 'android' ? 'okhttp' : 'urlSession';
  const supported = name => typeof name === 'string' &&
    (Object.keys(intervals[source]).includes(name) || Object.keys(sizes[source]).includes(name));
  function observation(o, keys) {
    return count(o?.dropped) && ((o.state === 'ready' && !o.dropped && exact(o, ['state','dropped',...keys])) ||
      (o.state === 'partial' && reasons.includes(o.reason) && exact(o, ['state','reason','dropped',...keys])));
  }
  function absent(o) {
    return count(o?.dropped) && (o.state === 'pending' ? !o.dropped && exact(o, ['state','dropped']) :
      exact(o, ['state','reason','dropped']) && (o.state === 'denied' ? !o.dropped && o.reason === 'policy' :
        ['partial','unavailable','interrupted'].includes(o.state) && reasons.includes(o.reason)));
  }
  function metric(m, rule, row) {
    if (!m || m.source !== source || !supported(m.name) || (measures && !measures.includes(m.name))) return false;
    const side = m.name.startsWith('request') ? 'request' :
      m.name.startsWith('response') && m.name !== 'response' ? 'response' : undefined;
    if (side && (!rule[side].pointers.length || ['denied','notRequested'].includes(row[side].state) ||
        (m.name.endsWith('Headers') && !rule[side].headers.length))) return false;
    const keys = ['name','state','source'];
    if (m.state === 'unavailable') return exact(m, [...keys,'reason']) && reasons.includes(m.reason);
    if (m.state !== 'ready') return false;
    keys.push('unit','quality');
    if (m.unit === 'bytes') return exact(m, [...keys,'counter','bytes']) && count(m.bytes) &&
      m.quality === 'measured' && typeof m.counter === 'string' && m.counter === sizes[source][m.name];
    return m.unit === 'ms' && exact(m, [...keys,'clock','from','to','startMs','endMs']) &&
      time(m.startMs) && time(m.endMs) && m.startMs <= m.endMs &&
      m.clock === (source === 'okhttp' ? 'elapsedNanos' : 'transactionDates') &&
      m.quality === (m.name.startsWith('wait') ? 'proxy' : 'measured') &&
      typeof m.from === 'string' && typeof m.to === 'string' &&
      !!intervals[source][m.name]?.includes(m.from + '/' + m.to);
  }
  function transport(o, rule, row) {
    if (absent(o)) return true;
    if (!observation(o, ['connections','transactions']) || o.reason === 'policy' ||
        !list(o.connections,8) || !list(o.transactions,8)) return false;
    const used = new Set();
    let marks = 0;
    for (const exchange of [false,true]) {
      const group = exchange ? o.transactions : o.connections;
      for (const [i,t] of group.entries()) {
        if (t?.ordinal !== i + 1 || !list(t.metrics,64) ||
            ![exchange ? 'completed' : 'connected','failed','cancelled','unknown'].includes(t.outcome)) return false;
        const keys = ['ordinal','metrics','outcome'];
        if (exchange) {
          if (!exact(t, [...keys,'kind','basis','protocol','reuse','cache','connectionOrdinals']) ||
              !(i ? ['redirect','retry','unknown'] : ['initial','unknown']).includes(t.kind) ||
              t.basis !== (t.kind === 'initial' ? 'firstExchange' : t.kind) ||
              !['http1','http2','http3','unknown'].includes(t.protocol) ||
              !['new','reused','unknown'].includes(t.reuse) ||
              !['hit','miss','revalidated','unknown'].includes(t.cache) || !list(t.connectionOrdinals,8)) return false;
          for (const id of t.connectionOrdinals) {
            if (!count(id) || !id || id > o.connections.length || used.has(id) ||
                t.reuse === 'reused' || t.cache === 'hit') return false;
            used.add(id);
          }
        } else if (!exact(t, keys)) return false;
        const seen = new Set(), spans = {};
        for (const m of t.metrics) {
          if (!metric(m, rule, row) || seen.has(m.name) || ['dns','connect','tls'].includes(m.name) === exchange) return false;
          seen.add(m.name);
          marks++;
          if (m.unit === 'ms') { marks++; spans[m.name] = m; }
        }
        if (spans.tls && !(spans.connect?.startMs <= spans.tls.startMs && spans.tls.endMs <= spans.connect.endMs)) return false;
        let prev;
        for (const phase of ['send','waitForHeaders','waitForResponse','headers','bodyRead','response']) {
          const m = spans[phase];
          if (!m) continue;
          if (prev && (prev.to === m.from ? prev.endMs !== m.startMs :
              (prev.name === 'send' && phase.startsWith('wait')) || prev.endMs > m.startMs)) return false;
          prev = m;
        }
      }
    }
    return marks > 0 && marks <= 64;
  }

  // J emits only proven synchronous edges and temporal commit observations.
  function correlation(o, row) {
    if (absent(o)) return true;
    if (!observation(o,['clock','observedThroughMs','nodes','edges','gaps']) ||
        o.clock !== 'jsPerformance' || !time(o.observedThroughMs) || !list(o.nodes,32) ||
        !list(o.edges,48) || !list(o.gaps,48) || o.edges.length + o.gaps.length > 48 ||
        (o.state === 'ready' && o.gaps.length)) return false;
    const ids = new Map(), unique = new Map();
    let seq = 0, ms = 0;
    for (const n of o.nodes) {
      const keys = ['id','kind','source','ms'];
      if (!count(n?.id) || !n.id || ids.has(n.id) || !time(n.ms) || n.ms > o.observedThroughMs) return false;
      ids.set(n.id,n);
      if (n.kind === 'commit') {
        if (!exact(n,[...keys,'commitSeq']) || n.source !== 'react' || !count(n.commitSeq) ||
            n.commitSeq <= seq || n.ms < ms) return false;
        seq = n.commitSeq;
        ms = n.ms;
      } else {
        if (unique.has(n.kind)) return false;
        unique.set(n.kind,n);
        if (n.kind === 'action') {
          if (!exact(n,[...keys,'actionId']) || n.source !== 'press' || typeof n.actionId !== 'string' ||
              !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(n.actionId)) return false;
        } else if (!exact(n,keys) || (n.kind === 'handler' ? n.source !== 'fabric' :
            !['send','loadend'].includes(n.kind) || n.source !== 'xhr')) return false;
      }
    }
    if (unique.get('send')?.ms !== row.ms || (unique.has('loadend') && (row.durationMs === undefined ||
        Math.abs(unique.get('loadend').ms - (row.ms + row.durationMs)) > 1e-6))) return false;
    const start = unique.get('action') || unique.get('handler') || unique.get('send');
    if (o.nodes.some(n => n.ms < start.ms)) return false;
    const pairs = new Set(), direct = new Set();
    for (const e of o.edges) {
      const from = ids.get(e?.from), to = ids.get(e?.to);
      if (!from || !to || from.ms > to.ms || pairs.has(e.from + '/' + e.to)) return false;
      pairs.add(e.from + '/' + e.to);
      const pair = from.kind + '/' + to.kind;
      const keys = ['from','to','level','basis'];
      if (e.level === 'direct') {
        if (!exact(e,keys) || !['action/handler/pressTicket','handler/send/synchronousHandler',
          'send/loadend/sameXhrAttempt'].includes(pair + '/' + e.basis) || typeof e.basis !== 'string') return false;
        direct.add(pair);
      } else if (!exact(e,[...keys,'reason']) || e.level !== 'temporal' || !reasons.includes(e.reason) ||
          e.basis !== 'sameClock' || !['send/commit','loadend/commit'].includes(pair)) return false;
    }
    const gaps = new Set();
    for (const g of o.gaps) {
      if (!exact(g,['fromKind','toKind','reason']) || !reasons.includes(g.reason) ||
          typeof g.fromKind !== 'string' || typeof g.toKind !== 'string') return false;
      const pair = g.fromKind + '/' + g.toKind;
      if (!['action/handler','handler/send','send/loadend','loadend/dispatch'].includes(pair) ||
          direct.has(pair) || gaps.has(pair)) return false;
      gaps.add(pair);
    }
    return (!unique.has('action') || (direct.has('action/handler') && direct.has('handler/send'))) &&
      (!unique.has('loadend') || direct.has('send/loadend')) &&
      (o.reason !== 'policy' || (!seq && !unique.has('loadend') &&
        o.gaps.some(g => g.fromKind === 'send' && g.toKind === 'loadend' && g.reason === 'policy')));
  }
  function sections(s, rule, row) {
    return names.every(k => !(k in s) || (rule?.extensions?.includes(k) && row.request.state !== 'denied' &&
      (row.response.state !== 'denied' || s[k]?.state === 'denied' ||
        (k === 'correlation' && s[k]?.state === 'partial' && s[k]?.reason === 'policy')) &&
      (k === 'transport' ? transport(s[k],rule,row) : correlation(s[k],row))));
  }
  return { names, source, extensions, supported, sections, transport, exact };
};
