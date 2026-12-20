'use strict';

// Coordinates belong to this exact full bundle. HMR invalidates its map
// before injecting a delta. Never look up the most recent map by URL.
module.exports = function createStack(global, location) {
  const snapshot = global.__RNBoxNetworkMap;
  return function initiator(site) {
    const source = location(site) ? { file: site.file, line: site.line, column: site.column } : undefined;
    const direct = source ? { source } : {};
    if (!snapshot) return { ...direct, reason: 'noMap' };
    if (snapshot !== global.__RNBoxNetworkMap) return { ...direct, reason: 'staleMap' };
    try {
      const frames = [];
      const stack = new Error().stack;
      for (const line of stack.slice(0, 32768).split('\n', 49).slice(1)) {
        const hit = /^    at .+? \((https?:\/\/[^()\s]+):(\d+):(\d+)\)$/.exec(line);
        if (!hit || hit[1] !== snapshot.url) continue;
        const columns = snapshot.lines[hit[2]];
        if (!columns) continue;
        for (let i = columns.length - 1; i >= 0; i--) {
          const [column, index, originalLine, originalColumn] = columns[i];
          if (column >= Number(hit[3])) continue;
          const frame = { file: snapshot.files[index], line: originalLine, column: originalColumn + 1 };
          if (location(frame)) frames.push(frame);
          break;
        }
        if (frames.length === 8) break;
      }
      return frames.length ? { ...direct, frames } : { ...direct, reason: 'noFrames' };
    } catch { return { ...direct, reason: 'unavailable' }; }
  };
};
