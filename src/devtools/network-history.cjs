'use strict';

// One instance per capture. Entries are immutable snapshots for the change log.
// Only the current record retains sections. Charge both copies of the summary.
module.exports = function createHistory(bytes, cancel, fail) {
  const limit = 2 * 1024 * 1024;
  const records = new Map(), pending = new Map(), changes = [], evictedStarts = [];
  const size = value => bytes(JSON.stringify(value)) + 1;
  let used = 0, seq = 0, id = 0, evicted = 0, dropped = 0, forgottenThrough = 0;

  function take(key) {
    const item = pending.get(key);
    if (item) {
      pending.delete(key);
      used -= item.bytes;
      return item.value;
    }
  }
  function reserve(key, value) {
    take(key);
    const cost = size(value);
    if (cost > limit) { dropped++; return; }
    while (pending.size && (pending.size >= 100 || used + cost > limit)) {
      take(pending.keys().next().value);
      dropped++;
    }
    trim(cost);
    if (used + cost > limit) { dropped++; return; }
    used += cost;
    pending.set(key, { value, bytes: cost });
  }
  function trim(extra = 0) {
    while (pending.size && used + extra > limit) {
      take(pending.keys().next().value);
      dropped++;
    }
    while (changes.length > 400 || (used + extra > limit && changes.length > 1)) used -= changes.shift().bytes;
    while (records.size && (records.size > 100 || used + extra > limit)) {
      const oldest = records.values().next().value;
      records.delete(oldest.key);
      used -= oldest.bytes;
      evictedStarts.push(oldest.row.startSeq);
      if (evictedStarts.length > 400) forgottenThrough = evictedStarts.shift();
      evicted++;
      cancel(oldest.key);
    }
  }
  // Commit observations are read with the detail. They do not generate
  // request transitions, but still consume the serialized retention budget.
  function reweigh(record) {
    if (records.get(record.key) !== record) return;
    used -= record.bytes;
    record.bytes = size(record.row) + size(record.sections);
    used += record.bytes;
    trim();
  }
  function save(record, fields) {
    if (records.get(record.key) !== record) return;
    const row = { ...record.row, ...fields, seq: ++seq };
    const cost = size(row);
    used -= record.bytes;
    record.row = row;
    record.bytes = cost + size(record.sections);
    used += record.bytes + cost;
    changes.push({ row, bytes: cost });
    trim();
  }
  function add(key, rule, fields, sections) {
    const record = { key, rule, sections, bytes: 0, row: { id: ++id, startSeq: seq + 1, source: 'xhr' } };
    records.set(key, record);
    save(record, fields);
  }
  function page(q, active) {
    const { after, mode, through = seq } = q;
    if (through > seq || after > through) fail('STALE_CURSOR');
    const snapshot = mode === 'snapshot';
    const rows = [];
    let next = through, lost = 0;
    if (mode !== 'head') {
      if (snapshot) {
        for (const position of evictedStarts) if (position > after && position <= through) lost++;
        // Beyond the bounded index, report a conservative upper bound rather
        // than treating a gap in a very old window as complete coverage.
        const unknown = Math.max(0, Math.min(through, forgottenThrough) - after);
        lost += Math.min(unknown, evicted - evictedStarts.length);
      } else {
        const floor = (changes[0]?.row.seq ?? seq + 1) - 1;
        lost = Math.max(0, Math.min(floor, through) - after);
      }
      let last = after;
      for (const { row } of snapshot ? records.values() : changes) {
        const position = snapshot ? row.startSeq : row.seq;
        if (position <= after) continue;
        if (position > through) break;
        if (rows.length === q.limit) { next = last; break; }
        rows.push(row);
        last = position;
      }
    }
    return { mode, active, rows, next, through, hasMore: next < through, lost, evicted, dropped };
  }
  function get({ rowId, selection }) {
    let record;
    for (const item of records.values()) if (item.row.id === rowId) { record = item; break; }
    if (!record) fail(rowId <= id ? 'EVICTED' : 'NOT_FOUND');
    const { row, sections, rule } = record;
    const { section, select, include } = selection;
    if (select !== undefined) {
      if (!rule?.[section].pointers.includes(select)) fail('SECURE');
      if (row[section].state === 'denied') return { row, sections: {} };
      const body = sections[section]?.body?.filter(item => item.pointer === select) ?? [];
      const state = !body.length && row[section].state === 'ready' ? 'missing' : row[section].state;
      return { row: { ...row, [section]: { ...row[section], state } }, sections: { [section]: { body } } };
    }
    const result = {};
    for (const name of include ?? ['request', 'response']) {
      const value = sections[name];
      if (!value) continue;
      if (name === 'request' || name === 'response') {
        if (include) result[name] = { body: value.body };
        else if (value.preview) result[name] = { preview: value.preview };
      } else result[name] = value;
    }
    if (include?.includes('request') && sections.query) result.query = sections.query;
    return { row, sections: result };
  }
  function stop() {
    for (const key of pending.keys()) take(key);
    for (const record of records.values()) {
      const { row } = record;
      if (row.state === 'pending' || row.response.state === 'pending') {
        save(record, { ...(row.state === 'pending' && { state: 'interrupted' }), response: { state: 'interrupted' } });
      }
    }
  }
  function clear() {
    records.clear();
    pending.clear();
    changes.length = evictedStarts.length = used = 0;
  }
  return { take, reserve, add, find: key => records.get(key), save, reweigh, page, get, stop, clear };
};
