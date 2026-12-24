'use strict';

// Each provider belongs to one emitted bundle. HMR retires it before evaluating
// any new code, even when the update later throws or reuses the same URL.
module.exports = function locations(table, onChange) {
  let stale = false;
  const revision = () => stale ? undefined : table?.revision;
  function invalidate() {
    if (stale) return;
    stale = true;
    onChange();
  }
  function lookup(expectedRevision, stack) {
    if (stale || expectedRevision !== revision()) return { reason: 'staleMap' };
    if (!expectedRevision) return { reason: 'noMap' };
    if (typeof stack !== 'string') return { reason: 'unavailable' };
    const found = [];
    for (const text of stack.slice(0, 32768).split('\n', 49).slice(1)) {
      const match = /^\s*at (?:.*? \()?([^\s()]+):(\d+):(\d+)\)?$/.exec(text);
      if (!match || match[1] !== table.url) continue;
      const line = Number(match[2]);
      const mapped = table.lines[line];
      if (!mapped) {
        // A gap in an app frame cannot turn a higher caller into the direct site.
        if (!found.length && table.ranges.some(([start, end]) => line >= start && line <= end))
          return { reason: 'noFrames' };
        continue;
      }
      const [width, columns] = mapped;
      const offset = Number(match[3]) - 1;
      if (offset < 0 || offset >= width) return { reason: 'noFrames' };
      let lo = 0, hi = columns.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (columns[mid][0] <= offset) lo = mid + 1;
        else hi = mid;
      }
      const tuple = columns[lo - 1];
      if (!tuple || tuple.length !== 4) {
        if (!found.length) return { reason: 'noFrames' };
        continue;
      }
      found.push({ file: table.files[tuple[1]], line: tuple[2], column: tuple[3] });
      if (found.length === 9) break;
    }
    const [source, ...frames] = found;
    return source ? { revision: expectedRevision, source, ...(frames.length && { frames }) } : { reason: 'noFrames' };
  }
  return { revision, lookup, invalidate };
};
