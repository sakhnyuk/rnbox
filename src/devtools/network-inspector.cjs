'use strict';

module.exports = function createNetworkInspector({ global, now, profile, policy, body, createHistory, initiator, matches, serviceOrigin, trace }) {
  const rules = policy.compile(profile);
  if (!rules) return;
  const fail = code => { throw Error(code); };
  let session, timer, expired = false;
  let opens = new WeakMap();

  function release() {
    global.clearTimeout(timer);
    opens = new WeakMap();
    body.reset();
    trace?.stop();
  }
  function disconnect() {
    const prior = session;
    session = undefined;
    release();
    prior?.history.clear();
    expired = false;
  }
  function stop() {
    if (!session.active) return;
    session.active = false;
    session.until = Math.min(now(), session.until) + 300000;
    release();
    session.history.stop();
    schedule();
  }
  function schedule() {
    const expected = session;
    const handle = global.setTimeout(() => {
      if (session !== expected || timer !== handle) return;
      if (now() < session.until) schedule();
      else current();
    }, Math.max(1, Math.ceil(session.until - now())));
    timer = handle;
  }
  function current() {
    if (session?.active && now() >= session.until) stop();
    if (session && now() >= session.until) {
      disconnect();
      expired = true;
    }
    return session;
  }
  function recording() {
    const capture = current();
    if (capture?.active) return capture.history;
  }
  function command(q) {
    const { captureId, generation, action } = q;
    const base = { captureId, generation, action };
    const live = current();
    if (action === 'start') {
      if (q.policy !== profile.name) fail('SECURE');
      if (live) fail('SESSION_BUSY');
      expired = false;
      session = { captureId, generation, active: true, until: now() + (q.durationMs ?? 60000),
        history: createHistory(policy.bytes, key => { body.cancel(key); trace?.cancel(key); }, fail) };
      if (q.extensions && !trace?.start({ captureId, generation },q.extensions,session.until,session.history)) {
        disconnect();
        fail('UNSUPPORTED');
      }
      schedule();
      return { ...base, cursor: 0 };
    }
    if (!live && expired) fail('EXPIRED');
    if (!live || live.captureId !== captureId || live.generation !== generation)
      fail(action === 'list' ? 'STALE_CURSOR' : 'STALE_REF');
    if (action === 'get' || action === 'list') trace?.poll();
    switch (action) {
      case 'list': return { ...base, ...live.history.page(q, live.active) };
      case 'get': return { ...base, ...live.history.get(q,trace?.project) };
      case 'stop': stop(); return { ...base, stopped: true };
      case 'clear': disconnect(); return { ...base, cleared: true };
      default: fail('INVALID_REQUEST');
    }
  }

  // Keep only the rule index and projected values, never the original URL.
  function open(xhr, method, url) {
    const history = recording();
    if (!history) return;
    history.take(opens.get(xhr));
    opens.delete(xhr);
    if (serviceOrigin && typeof url === 'string' && url.startsWith(serviceOrigin + '/') &&
        /^\/(?:symbolicate|open-stack-frame|open-url|inspector|json|index\.bundle|status)(?:[/?#]|$)/.test(url.slice(serviceOrigin.length))) {
      opens.set(xhr, false);
      return;
    }
    const match = policy.route(rules, method, url);
    if (!match) return;
    const key = {};
    opens.set(xhr, key);
    history.reserve(key, { index: rules.indexOf(match.rule), query: match.query, headers: [] });
  }
  function header(xhr, name, value) {
    const history = recording();
    const key = opens.get(xhr);
    if (!history || !key) return;
    const request = history.take(key);
    if (!request || typeof name !== 'string') return;
    const lower = name.toLowerCase();
    const rule = rules[request.index];
    if (lower === 'content-type') {
      // RN combines repeated values. Multiple MIME declarations are ambiguous.
      request.json = request.json === undefined && body.json(value);
    }
    if (rule.request.headers.includes(lower) && request.headers.length < 64) {
      const projected = policy.headerValue(lower, value);
      if (projected !== undefined) request.headers.push({ name: lower, value: projected });
    }
    history.reserve(key, request);
  }

  function project(sections, name, data, method) {
    const info = { state: data.kind === 'limit' ? 'tooLarge' : data.kind };
    if (data.size !== undefined) info.size = { bytes: data.size, method };
    if (data.fields) {
      const fields = data.fields.map(([pointer, value]) => ({ pointer, value }));
      const preview = [];
      let size = 2;
      for (const field of fields) {
        size += policy.bytes(JSON.stringify(field)) + (preview.length ? 1 : 0);
        if (size > 4096) { info.truncated = true; break; }
        preview.push(field);
      }
      sections[name] = { body: fields, preview };
    }
    return info;
  }
  function send(xhr, key, method, ms, source, value) {
    const history = recording();
    if (!history) return;
    if (opens.get(xhr) === false) return;
    const draft = history.take(opens.get(xhr));
    opens.delete(xhr);
    const rule = draft && rules[draft.index];
    const sections = { timing: { sendMs: ms } };
    const row = { method, ms, state: 'pending', request: { state: 'denied' }, response: { state: 'denied' } };
    if (rule && rule.methods.includes(method)) {
      row.url = rule.origin + rule.path;
      sections.initiator = initiator(source);
      row.request = project(sections, 'request',
        body.request(value, draft.json ? 'application/json' : '', rule.request.pointers), 'utf8');
      const denied = row.request.state === 'denied';
      sections.headers = { request: denied ? [] : draft.headers, response: [] };
      if (!denied) sections.query = draft.query;
      row.response = { state: 'pending' };
    }
    trace?.send(xhr,key,draft?.index,rule,row,sections);
    history.add(key, rule, row, sections);
  }

  function update(key, end, method) {
    // FileReader retains only the serial and projected timing/status, not xhr.
    return data => {
      const history = recording();
      const record = history?.find(key);
      if (!record) return;
      const response = project(record.sections, 'response', data, method);
      if (response.state === 'denied') record.sections.headers.response = [];
      trace?.finish(key,record,{ ...end,response });
      history.save(record, { ...end, response });
    };
  }
  function readerCurrent(key) {
    return () => {
      if (!matches()) disconnect();
      return !!recording()?.find(key);
    };
  }
  function finish(xhr, key, state, status, durationMs) {
    const history = recording();
    const record = history?.find(key);
    if (!record) return;
    const { rule, sections, row } = record;
    const end = { state, durationMs, ...(status >= 100 && status <= 599 && { status }) };
    sections.timing.loadendMs = row.ms + durationMs;
    if (!rule) return history.save(record, end);
    const complete = data => {
      const fields = { ...end, response: { state:data } };
      trace?.finish(key,record,fields);
      history.save(record,fields);
    };
    if (state !== 'done') return complete(state === 'timeout' ? 'timeout' : 'failed');
    const permitted = url => policy.route(rules, row.method, url)?.rule === rule;
    try {
      if (!permitted(xhr.responseURL)) return complete('denied');
      for (const name of rule.response.headers) {
        const value = policy.headerValue(name, xhr.getResponseHeader(name));
        if (value !== undefined) sections.headers.response.push({ name, value, merged: true });
      }
      if (status === 204 || status === 205 || row.method === 'HEAD') return complete('empty');
      const paths = rule.response.pointers;
      const method = paths.length && xhr.responseType === 'blob' ? 'blob' : 'utf8';
      body.response(xhr, permitted, paths, key, update(key, end, method), readerCurrent(key));
    } catch { complete('unavailable'); }
  }
  return { command, disconnect, open, header, send, finish, matches, active: () => session?.active === true,
    readiness: trace?.readiness, press: trace?.press,
    ...(trace && { hasDetails: () => !!current() }) };
};
