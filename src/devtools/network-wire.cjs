'use strict';

// Hermes counterpart of the v3 inspector schemas. Check the producer's output
// against the installed rule and the requested selection before JSON.stringify.
module.exports = function createNetworkWire(policy, profile, trace) {
  const fields = ['request', 'response', 'headers', 'initiator', 'timing'];
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  // An inherited URL, method or state would authorize fields but disappear
  // from JSON. Only use properties which the serializer will also see.
  const object = (o, keys) => !!o && typeof o === 'object' && !Array.isArray(o) &&
    Object.keys(o).every(k => keys.includes(k)) &&
    keys.every(k => !(k in o) || Object.prototype.hasOwnProperty.call(o, k));
  const count = n => Number.isSafeInteger(n) && n >= 0;
  const positive = n => count(n) && n > 0;
  const time = n => Number.isFinite(n) && n >= 0;
  const list = (a, max, valid) => Array.isArray(a) && a.length <= max && a.every(valid);
  function valid(q) {
    if (!q || q.op !== 'networkInspector' || typeof q.captureId !== 'string' ||
        !uuid.test(q.captureId) || !positive(q.generation)) return false;
    const only = (...extra) => object(q, ['op', 'captureId', 'generation', 'action', ...extra]);
    switch (q.action) {
      case 'start':
        return only('capture', 'policy', 'durationMs', ...(trace ? ['extensions'] : [])) &&
          (q.extensions === undefined || (trace && trace.extensions(q.extensions))) && q.capture === 'details' &&
          typeof q.policy === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(q.policy) &&
          (q.durationMs === undefined || (positive(q.durationMs) && q.durationMs <= 300000));
      case 'list':
        return only('mode', 'after', 'through', 'limit') && count(q.after) && positive(q.limit) && q.limit <= 25 &&
          (q.through === undefined || (count(q.through) && q.through >= q.after)) &&
          (['snapshot', 'changes'].includes(q.mode) || (q.mode === 'head' && !q.after && q.through === undefined));
      case 'get': {
        const s = q.selection;
        if (!only('rowId', 'selection') || !positive(q.rowId)) return false;
        if (object(s, ['section', 'select']) && ['request', 'response'].includes(s.section)) return !!policy.pointer(s.select);
        return object(s, ['include']) && (s.include === undefined || (list(s.include, trace ? 7 : 5, k => fields.includes(k) || (trace && trace.names.includes(k))) &&
          s.include.length > 0 && new Set(s.include).size === s.include.length));
      }
      case 'stop': return only();
      case 'clear': return only('details') && q.details === true;
      default: return false;
    }
  }

  const location = p => object(p, ['file', 'line', 'column']) && positive(p.line) && positive(p.column) &&
    typeof p.file === 'string' && p.file.length > 0 && p.file.length <= 512 &&
    !/^(?:\/|\w+:)|(?:^|\/)(?:\.\.|node_modules|\.rnbox)(?:\/|$)|[\\?#\x00-\x1f\x7f]/.test(p.file);
  const states = ['pending', 'ready', 'empty', 'denied', 'notRequested', 'missing', 'unsupported', 'tooLarge', 'invalid',
    'interrupted', 'unavailable', 'overloaded', 'timeout', 'failed', 'evicted'];
  function info(v, side) {
    if (!object(v, ['state', 'size', 'truncated']) || !states.includes(v.state)) return false;
    if (v.state === 'notRequested' && side.pointers.length) return false;
    if (!side.pointers.length || v.state === 'denied') return v.state !== 'ready' && object(v, ['state']);
    return (v.size === undefined || (object(v.size, ['method', 'bytes']) && ['blob', 'utf8'].includes(v.size.method) &&
      count(v.size.bytes))) && (v.truncated === undefined || typeof v.truncated === 'boolean');
  }
  const withheld = v => object(v, ['state']) && (v.state === 'denied' || v.state === 'interrupted');
  const ruleFor = row => profile.routes.find(r => r.origin + r.path === row.url && r.methods.includes(row.method));
  function directions(r) {
    if (r.url === undefined) return withheld(r.request) && withheld(r.response);
    const rule = ruleFor(r);
    return !!rule && info(r.request, rule.request) && info(r.response, rule.response);
  }
  function row(r) {
    return object(r, ['id', 'seq', 'startSeq', 'method', 'ms', 'durationMs', 'state', 'status', 'source', 'url', 'request', 'response']) &&
      positive(r.id) && positive(r.startSeq) && positive(r.seq) && r.seq >= r.startSeq && time(r.ms) && r.source === 'xhr' &&
      ['GET', 'HEAD', 'POST', 'DELETE', 'PUT', 'PATCH', 'OPTIONS', 'OTHER'].includes(r.method) &&
      directions(r) &&
      ['pending', 'done', 'abort', 'timeout', 'error', 'interrupted'].includes(r.state) &&
      (r.status === undefined || (positive(r.status) && r.status >= 100 && r.status <= 599)) &&
      (r.durationMs === undefined || time(r.durationMs)) &&
      (r.state !== 'pending' || (r.status === undefined && r.durationMs === undefined));
  }
  const text = v => typeof v === 'string' && v.length <= 4096 && policy.bytes(v) <= 4096;
  function pairs(values, names, query) {
    return list(values, 64, item => object(item, query ? ['name', 'value'] : ['name', 'value', 'merged']) &&
      names.includes(item.name) && text(item.value) && (query || policy.headerValue(item.name, item.value) === item.value) &&
      (item.merged === undefined || typeof item.merged === 'boolean'));
  }
  function sections(s, row, selection) {
    const rule = ruleFor(row);
    const { include, section, select } = selection;
    if (select && !rule?.[section].pointers.includes(select)) return false;
    const keys = select ? [section] : include ?? ['request', 'response'];
    if (!object(s, include?.includes('request') ? [...keys, 'query'] : keys)) return false;
    if (!rule && Object.keys(s).some(k => k !== 'timing')) return false;
    if (row.request.state === 'denied' && 'query' in s) return false;
    for (const side of ['request', 'response']) {
      if (row[side].state === 'denied' && (s.headers?.[side]?.length || s[side])) return false;
    }
    if (trace && !trace.sections(s, rule, row)) return false;
    if ('query' in s && !pairs(s.query, rule.query, true)) return false;
    if ('headers' in s && (!object(s.headers, ['request', 'response']) ||
        !pairs(s.headers.request, rule.request.headers) || !pairs(s.headers.response, rule.response.headers))) return false;
    if ('timing' in s) {
      if (!object(s.timing, ['sendMs', 'loadendMs'])) return false;
      const { sendMs, loadendMs } = s.timing;
      if (!time(sendMs) || (loadendMs !== undefined && (!time(loadendMs) || loadendMs < sendMs))) return false;
      // Outside the profile timing can only repeat the summary timestamps.
      if (!rule && (sendMs !== row.ms || loadendMs !==
          (row.durationMs === undefined ? undefined : row.ms + row.durationMs))) return false;
    }
    if ('initiator' in s) {
      const i = s.initiator;
      if (!object(i, ['source', 'frames', 'reason']) || !(i.source || i.frames?.length || i.reason) ||
          (i.source !== undefined && !location(i.source)) || (i.frames !== undefined && !list(i.frames, 8, location)) ||
          (i.reason !== undefined && !['unavailable', 'noMap', 'staleMap', 'noFrames', 'denied', 'disabled'].includes(i.reason))) return false;
    }
    for (const side of ['request', 'response']) {
      if (!(side in s)) continue;
      const key = include || select ? 'body' : 'preview';
      if (!object(s[side], [key])) return false;
      const items = s[side][key];
      if (items?.length && row[side].state !== 'ready') return false;
      if (!list(items, 64, item => object(item, ['pointer', 'value']) && rule[side].pointers.includes(item.pointer) &&
        (!select || item.pointer === select) && (item.value === null || typeof item.value === 'boolean' ||
          Number.isFinite(item.value) || text(item.value))) || new Set(items.map(v => v.pointer)).size !== items.length ||
          (key === 'preview' && policy.bytes(JSON.stringify(items)) > 4096)) return false;
    }
    return true;
  }
  function safe(q, r) {
    let budget = 6000;
    function plain(value, depth) {
      if (--budget < 0 || depth > 10) return false;
      if (value === null || typeof value !== 'object') return ['boolean', 'number', 'string'].includes(typeof value) || value === null;
      const array = Array.isArray(value);
      if (trace && (Object.getOwnPropertySymbols(value).length ||
          Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype))) return false;
      if ('toJSON' in value || (array && value.length > 64)) return false;
      const keys = Object.getOwnPropertyNames(value);
      if (array && keys.length !== value.length + 1) return false;
      return keys.every((key, index) => {
        if (array && key === 'length') return true;
        const d = Object.getOwnPropertyDescriptor(value, key);
        return (!array || key === String(index)) && d.enumerable && 'value' in d && plain(d.value, depth + 1);
      });
    }
    if (!plain(r, 0) || !r || r.action !== q.action || r.captureId !== q.captureId || r.generation !== q.generation) return false;
    const only = (...keys) => object(r, ['captureId', 'generation', 'action', ...keys]);
    switch (q.action) {
      case 'start': return only('cursor') && r.cursor === 0;
      case 'stop': return only('stopped') && r.stopped === true;
      case 'clear': return only('cleared') && r.cleared === true;
      case 'get': return only('row', 'sections') && row(r.row) && r.row.id === q.rowId &&
        sections(r.sections, r.row, q.selection);
      case 'list': {
        let previous = q.after;
        return only('mode', 'active', 'rows', 'next', 'through', 'hasMore', 'lost', 'evicted', 'dropped') &&
          r.mode === q.mode && typeof r.active === 'boolean' && count(r.lost) && count(r.evicted) && count(r.dropped) &&
          count(r.next) && count(r.through) && r.next >= q.after && r.next <= r.through &&
          r.hasMore === (r.next < r.through) && (!r.hasMore || r.next > q.after) &&
          (q.through === undefined || q.through === r.through) &&
          (q.mode !== 'head' || (!r.hasMore && !r.rows.length)) &&
          list(r.rows, q.limit, item => {
            if (!row(item)) return false;
            const position = q.mode === 'snapshot' ? item.startSeq : item.seq;
            if (position <= previous || position > r.next) return false;
            previous = position;
            return true;
          });
      }
      default: return false;
    }
  }
  return { fields, valid, safe, location };
};
