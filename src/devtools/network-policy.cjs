'use strict';

// Inlined by Metro. No URL, TextEncoder, Buffer or Node modules in the runtime.
module.exports = function createNetworkPolicy() {
  function bytes(text) {
    if (text.length >= 128 && !/[^\x00-\x7f]/.test(text)) return text.length;
    let size = text.length;
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      size += ch < 128 ? 0 : ch < 2048 ? 1 : 2;
      if (ch >= 0xd800 && ch <= 0xdbff) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) i++;
      }
    }
    return size;
  }

  function sensitive(key) {
    const name = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    return /auth|cookie|password|passwd|secret|token|apikey|privatekey|credential|session|accesskey|bearer|csrf|xsrf|signature|passphrase|^pin$|^pwd$|^key$|^jwt$|^sid$/.test(name) ||
      ['__proto__', 'prototype', 'constructor', 'tojson'].includes(key.toLowerCase());
  }

  // Content-Type parameters may include per-request multipart boundaries and
  // credentials. Retain the media type and an unambiguous UTF-8 charset only.
  function headerValue(name, value) {
    if (typeof value !== 'string' || value.length > 4096 || bytes(value) > 4096 ||
        /[\x00-\x1f\x7f]/.test(value)) return;
    if (name !== 'content-type') return value;
    const media = value.split(';', 1)[0].trim();
    if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(media)) return;
    const parameters = value.indexOf(';');
    return parameters >= 0 && /^; *charset *= *(?:"utf-8"|utf-8) *$/i.test(value.slice(parameters)) ? value : media;
  }

  function pointer(path) {
    if (typeof path !== 'string' || path.length > 512 || !path.startsWith('/')) return;
    const parts = path.slice(1).split('/');
    if (parts.length > 16 || !parts.every(key => /^(?:[A-Za-z0-9_.-]|~[01]){1,64}$/.test(key))) return;
    const keys = parts.map(key => key.replace(/~1/g, '/').replace(/~0/g, '~'));
    if (!keys.some(sensitive)) return keys;
  }

  function origin(value) {
    if (typeof value !== 'string' || value.length > 256) return false;
    const parsed = /^(https?):\/\/([a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?$/.exec(value);
    if (!parsed) return false;
    const [, scheme, host, port] = parsed;
    if (port && (+port > 65535 || +port === (scheme === 'https' ? 443 : 80))) return false;
    const labels = host.split('.');
    // Numeric last labels trigger noncanonical IPv4 parsing on some platforms.
    if (/^(?:[0-9]+|0x[0-9a-f]*)$/.test(labels[labels.length - 1])) {
      return labels.length === 4 && labels.every(n => /^(0|[1-9][0-9]{0,2})$/.test(n) && +n <= 255);
    }
    return labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  }
  const methods = ['GET', 'HEAD', 'POST', 'DELETE', 'PUT', 'PATCH', 'OPTIONS'];
  const exact = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).length === keys.length && keys.every(k => Object.getOwnPropertyDescriptor(obj, k)?.enumerable &&
      'value' in Object.getOwnPropertyDescriptor(obj, k));
  const list = (items, valid) => Array.isArray(items) && items.length <= 64 &&
    new Set(items).size === items.length && items.every(key => typeof key === 'string' && valid(key));
  const direction = d => exact(d, ['headers', 'pointers']) &&
    list(d.headers, h => /^[a-z0-9-]{1,64}$/.test(h) && !sensitive(h)) && list(d.pointers, pointer);
  const literal = s => /^[a-zA-Z0-9._~-]{1,128}$/.test(s) && s !== '.' && s !== '..';
  function compile(profile, v4 = false) {
    if (!exact(profile, ['name', 'routes']) || typeof profile.name !== 'string' ||
        !/^[a-z][a-z0-9_-]{0,63}$/.test(profile.name) || !Array.isArray(profile.routes) ||
        !profile.routes.length || profile.routes.length > 32) return;
    const routes = [];
    for (const r of profile.routes) {
      const extended = v4 && r && 'extensions' in Object(r);
      if (!exact(r, ['origin', 'methods', 'path', 'query', 'request', 'response', ...(extended ? ['extensions'] : [])]) ||
          (extended && (!list(r.extensions, k => ['transport', 'correlation'].includes(k)) || !r.extensions.length)) ||
          !origin(r.origin) || !list(r.methods, m => methods.includes(m)) || !r.methods.length ||
          !list(r.query, k => /^[A-Za-z0-9_.-]{1,64}$/.test(k) && !sensitive(k)) ||
          !direction(r.request) || !direction(r.response) ||
          typeof r.path !== 'string' || !r.path.startsWith('/') || r.path.length > 512) return;
      const segments = r.path === '/' ? [] : r.path.slice(1).split('/').map(part =>
        /^:[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(part) ? null : part);
      if (segments.length > 32 || segments.some(part => part !== null && !literal(part))) return;
      if (routes.some(rule => r.origin === rule.origin && r.methods.some(m => rule.methods.includes(m)) &&
          rule.segments.length === segments.length &&
          segments.every((s, i) => s === null || rule.segments[i] === null || s === rule.segments[i]))) return;
      routes.push({ ...r, segments });
    }
    if (v4 && !routes.some(r => r.extensions)) return;
    if (bytes(JSON.stringify(profile)) <= 32768) return routes;
  }

  function route(rules, method, url) {
    for (const rule of rules) {
      if (!rule.methods.includes(method)) continue;
      const query = match(url, rule.origin, rule.segments, rule.query);
      if (query) return { rule, query: query.map(([name, value]) => ({ name, value })) };
    }
  }

  // Compare the original spelling against a validated, canonical origin. Reject
  // paths that could change meaning after normalization. A null segment matches
  // one component only and its value never leaves this function.
  function match(url, origin, segments, names) {
    if (typeof url !== 'string' || url.length > 8192 ||
        /[#\\\x00-\x20\x7f]/.test(url)) return;
    const index = url.indexOf('?');
    const address = index < 0 ? url : url.slice(0, index);
    if (address !== origin && !address.startsWith(origin + '/')) return;
    const path = address.slice(origin.length + 1);
    if (path.length + 1 > 512) return;
    const actual = path ? path.split('/') : [];
    if (actual.length !== segments.length || actual.some((part, i) =>
      !literal(part) ||
      (segments[i] !== null && segments[i] !== part))) return;

    const pairs = [];
    if (index < 0) return pairs;
    // Some query parsers also treat ';' as a separator. Never include the
    // following parameter in an allowed value on the basis of one parser.
    if (url.includes(';', index)) return;
    for (const item of url.slice(index + 1).split('&')) {
      const split = item.indexOf('=');
      const key = split < 0 ? item : item.slice(0, split);
      if (/[%+]/.test(key)) return;
      const allowed = names.find(name => name === key);
      if (!allowed || sensitive(allowed)) continue;
      let value;
      try { value = split < 0 ? '' : decodeURIComponent(item.slice(split + 1).replace(/\+/g, ' ')); }
      catch { return; }
      if (pairs.length >= 64 || bytes(value) > 4096 || /[%\x00-\x1f\x7f]/.test(value)) return;
      pairs.push([allowed, value]);
    }
    return pairs;
  }

  // Bound nesting and total members *before* JSON.parse. This is only a budget
  // check, the engine still validates all syntax. Skip escaped characters in strings.
  function bounded(text) {
    let depth = 0, members = 0;
    // Let the engine skip runs of ordinary characters. A backslash skips
    // exactly one UTF-16 code unit, including a quote or another backslash.
    const delimiters = /["\[\]{},]/g;
    const end = /["\\]/g;
    let token;
    while ((token = delimiters.exec(text))) {
      const c = token[0];
      if (c === '"') {
        end.lastIndex = delimiters.lastIndex;
        let terminator;
        while ((terminator = end.exec(text)) && terminator[0] === '\\') end.lastIndex++;
        if (!terminator) return false;
        delimiters.lastIndex = end.lastIndex;
        continue;
      }
      if (c === '[' || c === '{') {
        if (++depth > 16) return false;
        members++;
      } else if (c === ']' || c === '}') depth--;
      else if (c === ',') members++;
      if (members > 1024) return false;
    }
    return true;
  }

  // Only walk a fresh JSON parse, never an application's response object.
  // Returning pairs keeps array indices sparse and prevents dynamic property writes.
  function project(text, paths) {
    if (typeof text !== 'string' || text.length > 65536 || bytes(text) > 65536 || !bounded(text)) return;
    let root;
    try { root = JSON.parse(text); } catch { return; }
    const fields = [];
    for (const path of paths) {
      const keys = pointer(path);
      if (!keys) return;
      let value = root;
      for (const key of keys) {
        if (!value || typeof value !== 'object' || (Array.isArray(value) && !/^(0|[1-9][0-9]*)$/.test(key))) {
          value = undefined;
          break;
        }
        value = Object.getOwnPropertyDescriptor(value, key)?.value;
      }
      if (value === undefined || (value !== null && typeof value === 'object')) continue;
      if ((typeof value === 'string' && bytes(value) > 4096) ||
          (typeof value === 'number' && !Number.isFinite(value))) return;
      fields.push([path, value]);
    }
    return fields;
  }

  return { bytes, sensitive, pointer, match, project, compile, route, headerValue };
};
