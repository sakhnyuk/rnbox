'use strict';

// One instance per generation. Entries are immutable snapshots for the change log.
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
  function save(record, fields) {
    if (records.get(record.key) !== record) return;
    const row = { ...record.row, ...fields, seq: ++seq };
    const cost = size(row);
    used -= record.bytes;
    record.row = row;
    // Reserve the compact 28-entry commit window once. A read expands it
    // into a bounded graph without mutating history or adding change rows.
    record.bytes = cost + size(record.sections) + (record.window ? 2304 : 0);
    used += record.bytes + cost;
    changes.push({ row, bytes: cost });
    trim();
  }
  function add(key, fields, sections, initialize) {
    const record = { key, sections, bytes: 0, row: { id: ++id, startSeq: seq + 1 } };
    records.set(key, record);
    initialize?.(record);
    save(record, fields);
  }
  function page(q) {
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
    return { mode, rows, next, through, hasMore: next < through, lost, evicted, dropped };
  }
  return { take, reserve, add, find: key => records.get(key), save, page,
    entries: () => records.values(), loss: () => dropped + evicted, drop() { dropped++; } };
};
