'use strict';

module.exports = function createNetworkBody(global, policy) {
  const active = new Map();
  const limit = 64 * 1024;

  function json(mime) {
    return typeof mime === 'string' && mime.length <= 256 &&
      /^[ \t]*application\/(?:[a-z0-9][a-z0-9!#$&^_.+-]*\+)?json[ \t]*(?:;[ \t]*charset[ \t]*=[ \t]*(?:"utf-8"|utf-8)[ \t]*)?$/i.test(mime);
  }

  function text(value, paths, blobSize) {
    if (typeof value !== 'string') return { kind: 'unsupported' };
    if (value.length > limit) return { kind: 'limit' };
    const bytes = policy.bytes(value);
    if (bytes > limit) return { kind: 'limit' };
    if (!bytes) return blobSize ? { kind: 'unavailable' } : { kind: 'empty', size: 0 };
    const fields = policy.project(value, paths);
    return fields ? { kind: 'ready', fields, size: blobSize ?? bytes } : { kind: 'invalid' };
  }

  function request(value, mime, paths) {
    if (value == null || value === '') return { kind: 'empty' };
    if (typeof value !== 'string' || !json(mime)) return { kind: 'unsupported' };
    return paths.length ? text(value, paths) : { kind: 'notRequested' };
  }

  // A reader callback captures only its unique token. Removing the entry also
  // invalidates a saved callback, even if the same request key is reused.
  function take(token, abort) {
    const job = active.get(token);
    if (!job) return;
    active.delete(token);
    const { reader, timer } = job;
    try { global.clearTimeout(timer); } catch {}
    try { reader.onload = reader.onerror = reader.onabort = null; } catch {}
    if (abort) {
      try { reader.abort(); } catch {}
    }
    return job;
  }
  function settle(token, success, abort = false, timeout = false) {
    const job = take(token, abort);
    if (!job) return;
    if (job.current && !job.current()) return;
    let result = { kind: timeout ? 'timeout' : 'unavailable' };
    if (success) {
      try { result = text(job.reader.result, job.paths, job.size); } catch {}
    }
    try { job.emit(result); } catch {}
  }
  function listen(token, reader) {
    reader.onload = () => settle(token, true);
    reader.onerror = reader.onabort = () => settle(token, false);
    return global.setTimeout(() => settle(token, false, true, true), 5000);
  }
  function cancel(key) {
    for (const [token, job] of active) if (job.key === key) take(token, true);
  }
  function reset() {
    for (const token of active.keys()) take(token, true);
  }

  function response(xhr, allowed, paths, key, emit, current) {
    let token;
    try {
      // Never fall back to the initial URL. A redirect may leave the profile.
      if (!allowed(xhr.responseURL)) return emit({ kind: 'denied' });
      if (!json(xhr.getResponseHeader('content-type'))) return emit({ kind: 'unsupported' });
      if (!paths.length) return emit({ kind: 'notRequested' });
      const type = xhr.responseType;
      if (type === '' || type === 'text') return emit(text(xhr.response, paths));
      if (type !== 'blob') return emit({ kind: 'unsupported' });
      const blob = xhr.response;
      if (!blob || typeof global.Blob !== 'function' || Object.getPrototypeOf(blob) !== global.Blob.prototype) {
        return emit({ kind: 'unsupported' });
      }
      // RN exposes size through a getter which throws after Blob.close().
      const size = blob.size;
      if (!Number.isSafeInteger(size) || size < 0) return emit({ kind: 'unavailable' });
      if (!size) return emit({ kind: 'empty', size });
      if (size > limit) return emit({ kind: 'limit', size });
      if (active.size >= 4) return emit({ kind: 'overloaded', size });
      if (typeof global.FileReader !== 'function') return emit({ kind: 'unavailable' });
      const reader = new global.FileReader();
      token = {};
      const job = { reader, paths, key, size, emit, current };
      active.set(token, job);
      job.timer = listen(token, reader);
      emit({ kind: 'pending', size });
      if (active.has(token)) reader.readAsText(blob, 'UTF-8');
    } catch {
      if (token) settle(token, false, true);
      else emit({ kind: 'unavailable' });
    }
  }

  return { json, request, response, cancel, reset };
};
