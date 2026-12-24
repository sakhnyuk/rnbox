'use strict';

// Validate native transport evidence before copying it into the app history.
module.exports = function traceWire(platform) {
  const reasons = ['notObserved', 'notApplicable', 'reused', 'cache', 'unsupported', 'ambiguous',
    'clockInvalid', 'dropped', 'cancelled', 'timeout', 'contextLost', 'missingHandler', 'conflict',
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
      exact(o, ['state','reason','dropped']) &&
        ['partial','unavailable','interrupted'].includes(o.state) && reasons.includes(o.reason));
  }
  function metric(m) {
    if (!m || m.source !== source || !supported(m.name)) return false;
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
  function transport(o) {
    if (absent(o)) return true;
    if (!observation(o, ['connections','transactions']) ||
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
          if (!metric(m) || seen.has(m.name) || ['dns','connect','tls'].includes(m.name) === exchange) return false;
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

  return { source, transport, measures: [...Object.keys(intervals[source]), ...Object.keys(sizes[source])] };
};
