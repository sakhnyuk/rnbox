'use strict';

module.exports = function createRecorder({ global, roots, inspector, fail, now, bytes, embedded, sequence }) {
  let recording;
  function current() {
    if (recording && now() >= recording.expires) stop();
    return recording;
  }
  function stop() {
    if (recording?.timer != null) global.clearTimeout(recording.timer);
    recording = undefined;
  }
  function mark(event) {
    const r = current();
    if (embedded && r && event.type === 'dispatch') {
      const { source } = event;
      if (r.dispatches.length >= 200) { r.dispatches.shift(); r.dispatchDropped++; }
      r.dispatches.push({ ms: now(), source, afterCommitSeq: sequence() });
      return;
    }
    if (!r?.trace) return;
    const item = { seq: ++r.seq, ms: now(), ...event };
    const size = bytes(JSON.stringify(item)) + 1;
    r.events.push({ item, size });
    r.bytes += size;
    while (r.events.length > 200 || r.bytes > 216 * 1024) {
      r.bytes -= r.events.shift().size;
      r.dropped++;
    }
  }

  function aggregate(r, fiber, info, prior) {
    const { name, source } = info;
    const key = JSON.stringify([name, source]);
    let entry = r.top.get(key);
    if (!entry) {
      if (r.top.size >= 512) { r.omitted++; return; }
      entry = { name, source, renders: 0, inclusiveMs: 0, selfMs: 0 };
      r.top.set(key, entry);
    }
    // A reused child can still carry its duration from a previous render.
    let self = fiber.actualDuration;
    let left = 20000;
    for (let c = fiber.child; c; c = c.sibling) {
      if (--left < 0) { r.omitted++; return; }
      if (!prior?.seen.has(c)) self -= c.actualDuration || 0;
    }
    entry.renders++;
    entry.inclusiveMs += fiber.actualDuration;
    entry.selfMs += Math.max(0, self);
  }
  function scan(r, root, summary) {
    const start = now();
    const prior = r.snapshots.get(root);
    // A missed commit invalidates comparisons. Rebuild a baseline before
    // attributing work, even when the current Fiber still has old flags.
    const rebuilding = prior === null;
    r.snapshots.set(root, null);
    let truncated = false;
    const seen = new WeakSet();
    const nodes = new Map();
    const components = [];
    let omitted = 0;
    let remaining = 24 * 1024;
    function append(component) {
      if (components.length === 40 || remaining <= 0) { omitted++; return; }
      const size = bytes(JSON.stringify(component));
      if (size > remaining) { omitted++; return; }
      remaining -= size;
      components.push(component);
    }
    const complete = inspector.walk(root, fiber => {
      seen.add(fiber);
      if (![0, 1, 11, 14, 15].includes(fiber.tag)) return;
      const info = inspector.describe(fiber);
      const { id, name, source } = info;
      const reused = prior?.seen.has(fiber);
      const old = prior?.nodes.get(id);
      if (nodes.size >= 1024) { truncated = true; omitted++; return; }
      const rendered = !rebuilding && !reused && (old ? (fiber.flags & 1) : !prior?.truncated);
      if (summary && r.timing && rendered && Number.isFinite(fiber.actualDuration) && fiber.actualDuration >= 0) {
        aggregate(r, fiber, info, prior);
      }
      if (embedded && summary && rendered && inspector.tracked(fiber)) append({ id, name, source });
      // Keep trace snapshots separate from the previous explicit react read.
      const tracked = r.trace && inspector.tracked(fiber);
      const data = tracked ? (reused && old ? old.data : inspector.fields(fiber)) : undefined;
      nodes.set(id, { name, source, data });
      if (!summary || !tracked || reused) return;
      const changes = old?.data ? inspector.diff(old.data, data) : [];
      if (!rendered && !changes.length) return;
      if (changes.length > 64) omitted += changes.length - 64;
      append({ name, source, id, phase: old ? 'update' : 'mount', changes: changes.slice(0, 64) });
    }, { left: 20000, until: Math.min(start + 50, r.expires) });
    if (!complete || rebuilding) omitted++;
    if (complete && !truncated && r.trace && prior) {
      for (const [id, entry] of prior.nodes) {
        if (entry.data && !nodes.has(id)) append({ id, name: entry.name, source: entry.source, phase: 'unmount' });
      }
    }
    if (complete) r.snapshots.set(root, { seen, nodes, truncated });
    r.omitted += omitted;
    r.scanMs += Math.max(0, now() - start);
    if (embedded && summary && complete && !rebuilding) summary.components = components;
    if (summary && r.trace) mark({ type: 'commit', commitSeq: summary.seq, durationMs: summary.durationMs, components, omitted });
  }

  function commit(root, summary) {
    const r = current();
    if (!r) return;
    r.commits++;
    if (summary.durationMs === undefined) r.timing = false;
    else r.inclusiveMs += summary.durationMs;
    // The profile owns its tail. Never add attribution to react().commits.
    const sample = embedded ? { ...summary } : summary;
    try { scan(r, root, sample); } catch { r.omitted++; }
    if (embedded) {
      r.firstSeq ??= sample.seq;
      r.lastSeq = sample.seq;
      const size = bytes(JSON.stringify(sample)) + 1;
      r.samples.push({ sample, size });
      r.bytes += size;
      // Leave space for 200 dispatch positions (including escaped UTF-8),
      // ten timing aggregates, connection metadata and both envelopes.
      while (r.samples.length > 100 || r.bytes > 512 * 1024) {
        r.bytes -= r.samples.shift().size;
        r.dropped++;
      }
    }
  }
  function command(q) {
    const trace = q.op === 'trace';
    let r = current();
    if (q.mode === 'start') {
      if (r) fail('SESSION_BUSY', 'React recorder is active');
      r = {
        trace, token: trace ? {} : undefined, recordingId: q.recordingId, actionId: q.actionId, expires: trace ? now() + q.timeoutMs : embedded ? now() + 60000 : Infinity,
        timing: roots.size > 0, commits: 0, inclusiveMs: 0, scanMs: 0, top: new Map(), snapshots: new WeakMap(),
        events: [], bytes: 0, seq: 0, dropped: 0, omitted: 0, pendingRequests: 0, pendingHandlers: 0,
      };
      if (embedded) Object.assign(r, { samples: [], dispatches: [], dispatchDropped: 0 });
      for (const root of roots) {
        if (!(root.current.mode & 2)) r.timing = false;
        scan(r, root);
      }
      if (trace || embedded) {
        const remaining = r.expires - now();
        if (remaining <= 0) fail('TIMEOUT', 'Trace expired during initial scan');
        r.timer = global.setTimeout(() => { if (recording === r) stop(); }, remaining);
      }
      recording = r;
    }
    if (!r || trace !== r.trace || r.recordingId !== q.recordingId || r.actionId !== q.actionId) {
      fail('NOT_FOUND', 'Recording not active');
    }
    const profile = {
      source: 'react', active: q.mode !== 'stop', timing: r.timing, commits: r.commits,
      scanMs: r.scanMs, dropped: r.dropped, omitted: r.omitted,
      inclusiveMs: r.timing ? r.inclusiveMs : undefined,
      reason: r.timing ? undefined : 'React render timing unavailable',
      top: r.timing ? Array.from(r.top.values()).sort((a, b) => b.selfMs - a.selfMs).slice(0, 10) : [],
    };
    if (embedded) {
      Object.assign(profile, {
        samples: r.samples.map(row => row.sample), firstSeq: r.firstSeq, lastSeq: r.lastSeq,
        dispatches: r.dispatches.slice(), dispatchDropped: r.dispatchDropped,
      });
      if (r.timing) profile.topOmitted = Math.max(0, r.top.size - profile.top.length);
    }
    if (q.mode === 'stop') stop();
    if (!trace) return profile;
    return {
      source: 'react', recordingId: r.recordingId, profile, events: r.events.map(e => e.item),
      pendingRequests: r.pendingRequests, pendingHandlers: r.pendingHandlers, dropped: r.dropped, omitted: r.omitted,
    };
  }

  return { current, mark, commit, command, disconnect() { if (embedded) stop(); } };
};
