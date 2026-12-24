// Shared by Hermes and the wire validator. Keep this module free of Node and schema imports.
export const maskLimits = Object.freeze({
  bodyBytes: 65536, depth: 16, keys: 1024, name: 64, string: 96, headers: 32, headerValue: 160,
});

// Match words in camelCase, HTTP acronyms and delimited names. Substrings such as
// "pin" in "shipping" or "auth" in "author" don't identify credentials.
function words(text: string) {
  return text.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .toLowerCase().split(/[^a-z]+/).filter(Boolean);
}
function sensitive(text: string) {
  if (text.length > maskLimits.headerValue) return true;
  const parts = words(text);
  return parts.some(w =>
    /^(?:auth|oauth|authn|authz|authentication|login|signin|bearer|basic|cookies?|session|jwt|csrf|xsrf|nonce|signature|digest)$/.test(w) ||
    /^(?:private|confidential|secure|keys?|pwd|pass|pin|otp|totp|cvv|cvc|ssn|pan|iban|email|phone|username|ids?|uuid|guid|uid)$/.test(w) ||
    /password|passwd|passphrase|secret|token|credential|apikey|accesskey|pincode|passcode|sessionid|setcookie|authorization|securetext/.test(w) ||
    /^(?:user|account|client|device|customer|order|request|trace|payment|profile|member|object|external)ids?$/.test(w)) ||
    /(?:^| )(?:credit card|card number|security answer|one time|sign in|log in|(?:access|security|verification|recovery|reset) code)(?: |$)/.test(parts.join(' '));
}

// Opaque identifiers, encodings and token-like runs can occur under unrelated names.
function opaque(text: string) {
  if (/%[a-f\d]{2}|[a-z\d+/]{4,}={1,2}(?:$|\s)|[a-z\d_-]{5,}\.[a-z\d_-]{5,}\.[a-z\d_-]{5,}/i.test(text)) return true;
  if (/(?:^|\s)(?:sk|pk|ghp|github_pat|xox[baprs])[-_]|[a-f\d]{8}-(?:[a-f\d]{4}-){3}/i.test(text)) return true;
  if (/^[a-z\d_+/-]{12,}$/i.test(text) && /[a-z]/i.test(text) && /\d.*\d.*\d/.test(text)) return true;
  for (const run of text.match(/[a-z\d]+/gi) ?? []) {
    if (/^\d{9,}$|^[a-f\d]{12,}$|[bcdfghjklmnpqrstvwxyz]{7}/i.test(run)) return true;
    if (run.length < 8) continue;
    if (/\d/.test(run) && /[a-z]/i.test(run) && (run.length >= 12 || /[A-Z]/.test(run) || /\d.*\d.*\d/.test(run))) return true;
    const pieces = words(run);
    if (/[A-Z]{2,}[a-z]+[A-Z]{2,}/.test(run) ||
        (pieces.length >= 4 && pieces.some(p => p.length === 1))) return true;
    for (const piece of pieces) {
      if (piece.length < 12) continue;
      const distinct = new Set(piece).size;
      if (distinct > piece.length * 0.8 || distinct >= 14) return true;
    }
  }
  return false;
}

function displayLabel(label: string) {
  return /^[a-z]+(?:-[a-z]+)*$/.test(label) && !sensitive(label) && !opaque(label);
}

function displayHost(host: string) {
  if (['localhost', '127.0.0.1', '10.0.2.2', '[::1]'].includes(host)) return host;
  const labels = host.toLowerCase().split('.');
  if (host.length > 253 || labels.length < 2 || labels.length > 8 ||
      !labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return;
  const suffix = labels.pop()!;
  const domain = labels.pop()!;
  if (!/^[a-z]{2,24}$/.test(suffix) || !displayLabel(suffix) || !displayLabel(domain)) return;
  return [...labels.map(s => displayLabel(s) ? s : 'redacted'), domain, suffix].join('.');
}

const credentialRoute = /^(?:login|signin|sign-in|reset|recover|verify|activate|redeem|auth|oauth|password|token|pin|secret)$/i;
function displayPath(parts: string[]) {
  let privateTail = false, identifier = false, auth = false;
  return parts.map(part => {
    if (!part) return '';
    const hide = privateTail || (identifier && !/^(?:me|self)$/.test(part));
    if (auth) {
      auth = false;
      privateTail = true;
      return /^(?:login|logout|refresh|signin|signout|sign-in|sign-out|register|reset|verify)$/.test(part)
        ? part : ':redacted';
    }
    auth = !hide && /^(?:auth|oauth)$/.test(part);
    if (auth) return part;
    identifier = /^(?:users?|accounts?|profiles?|customers?|members?|devices?|emails?|phones?)$/i.test(part);
    // Do not let a delimiter, encoded slash or repeated slash reveal a credential downstream.
    if (credentialRoute.test(part)) {
      privateTail = true;
      return hide ? ':redacted' : part;
    }
    if (part.includes('%')) {
      try {
        const decoded = decodeURIComponent(part);
        if (/[/%\\]/.test(decoded) || credentialRoute.test(decoded) || sensitive(decoded)) privateTail = true;
      } catch { privateTail = true; }
      return ':redacted';
    }
    if (sensitive(part)) privateTail = true;
    if (hide || privateTail || opaque(part)) return ':redacted';
    return /^(?:[a-z][a-zA-Z]*(?:[-_.][a-zA-Z]+)*|v[1-9]\d?)$/.test(part) ? part : ':redacted';
  });
}

export function maskUrl(input: unknown): string | undefined {
  if (typeof input !== 'string' || input.length > 8192 || /[\\\x00-\x20\x7f]/.test(input)) return;
  const url = /^(https?):\/\/([^/?#]+)(\/[^?#]*)?/i.exec(input);
  if (!url) return;
  const authority = url[2]!;
  const server = /^(\[::1\]|[^:@]+)(?::([1-9]\d{0,4}))?$/.exec(authority.slice(authority.lastIndexOf('@') + 1));
  if (!server || Number(server[2]) > 65535) return;
  const host = displayHost(server[1]!);
  if (!host) return;
  const parts = (url[3] ?? '/').slice(1).split('/');
  if (parts.length > 32) return;
  const path = displayPath(parts);
  const result = url[1]!.toLowerCase() + '://' + host + (server[2] ? ':' + server[2] : '') + '/' + path.join('/');
  return result.length <= 768 ? result : undefined;
}

function displayField(key: string) {
  return key.length <= maskLimits.name && /^[A-Za-z][A-Za-z0-9_.-]*$/.test(key) &&
    !/^(?:prototype|constructor)$/i.test(key) && !sensitive(key) && !opaque(key);
}

function displayText(value: string) {
  return !/[\x00-\x1f\x7f@?#\\]|:\/\/|(?:^|\s)\d{4,}(?:$|\s)|\d{1,3}(?:\.\d{1,3}){3}/.test(value) &&
    !sensitive(value) && !opaque(value);
}

function displayScalar(value: unknown): value is string | boolean | number {
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) < 1e9;
  return typeof value === 'string' && value.length <= maskLimits.string && !/[=<>]/.test(value) && displayText(value);
}

export type Header = { name: string; value: string };
export function validHeader({ name, value }: Header) {
  if (!/^[a-z][a-z\d_-]*$/.test(name) || !displayField(name) ||
      /^(?:etag|location|referer|referrer|forwarded|x-forwarded-.*|user-agent|if-none-match|if-match|content-disposition)$/.test(name))
    return false;
  if (name === 'content-length') return /^\d{1,12}$/.test(value);
  return !!value && value.length <= maskLimits.headerValue && value === value.trim() &&
    !/[;"<>]|=(?!\d+(?:\.\d+)?(?:,|$|\s))/.test(value) && displayText(value);
}

// Call this at each observed setRequestHeader, before adding a pair to the row.
export function maskHeader(name: unknown, value: unknown): Header | undefined {
  if (typeof name !== 'string' || name.length > maskLimits.name || typeof value !== 'string' ||
      value.length > 16384 || /[\r\n]/.test(value)) return;
  const pair = { name: name.toLowerCase(), value: value.split(';', 1)[0]!.trim() };
  return validHeader(pair) ? pair : undefined;
}

// Consume already observed header lines. Discard parameters, multipart boundaries,
// filenames and sensitive pairs before retaining the result.
export function maskHeaders(lines: unknown): Header[] {
  if (typeof lines !== 'string' || lines.length > 16384) return [];
  const result: Header[] = [];
  for (const line of lines.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon < 1 || colon > maskLimits.name) continue;
    const pair = maskHeader(line.slice(0, colon), line.slice(colon + 1));
    if (pair) result.push(pair);
    if (result.length === maskLimits.headers) break;
  }
  return result;
}

export type ShapeNode = {
  depth: number;
  kind: 'array' | 'object' | 'boolean' | 'string' | 'number' | 'null' | 'redacted';
  name?: string | undefined;
  value?: boolean | number | string | undefined;
};

// Validate the same names, values and ancestry that the device can emit.
export function validShape(nodes: ShapeNode[]) {
  const parents: ShapeNode['kind'][] = [];
  for (const [index, node] of nodes.entries()) {
    const { kind, depth, name, value } = node;
    if (depth > parents.length || (depth === 0) !== (index === 0)) return false;
    const parent = parents[depth - 1];
    if (parent === 'object') {
      if (kind === 'redacted' ? name !== undefined : !name || !displayField(name)) return false;
    } else if (name !== undefined || (depth && parent !== 'array')) return false;
    if (value !== undefined && (typeof value !== kind || !displayScalar(value))) return false;
    parents.length = depth;
    parents.push(kind);
  }
  return !!nodes.length;
}

// Count UTF-8 bytes without a Buffer or TextEncoder. Only parse bounded, freshly received
// text. Never traverse application-owned objects or call their getters or serializers.
function withinBudget(text: string) {
  let bytes = 0, depth = 0, quoted = false, escaped = false;
  for (const ch of text) {
    const n = ch.codePointAt(0)!;
    bytes += n < 128 ? 1 : n < 2048 ? 2 : n < 65536 ? 3 : 4;
    if (bytes > maskLimits.bodyBytes) return false;
    if (escaped) escaped = false;
    else if (quoted && ch === '\\') escaped = true;
    else if (ch === '"') quoted = !quoted;
    else if (!quoted) {
      if (ch === '[' || ch === '{') depth++;
      if (ch === ']' || ch === '}') depth--;
      if (depth > maskLimits.depth) return false;
    }
  }
  return true;
}

type Body = { state: 'ready'; shape: ShapeNode[] } |
  { state: 'empty' | 'unsupported' | 'tooLarge' | 'invalid' };
export function maskJson(text: unknown): Body {
  if (typeof text !== 'string') return { state: 'unsupported' };
  if (!text) return { state: 'empty' };
  if (text.length > maskLimits.bodyBytes || !withinBudget(text)) return { state: 'tooLarge' };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { state: 'invalid' }; }
  const shape: ShapeNode[] = [];
  function visit(value: unknown, depth: number, name?: string): boolean {
    if (shape.length >= maskLimits.keys) return false;
    // A descriptor can put a credential's name beside its value, in either order.
    if ((name !== undefined && !displayField(name)) ||
        (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && sensitive(value[0])) ||
        (value && typeof value === 'object' && !Array.isArray(value) &&
          Object.entries(value).some(([key, label]) => /^(?:name|key|field|type|label|path)$/i.test(key) &&
            typeof label === 'string' && sensitive(label)))) {
      shape.push({ depth, kind: 'redacted' });
      return true;
    }
    const kind = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value === 'object' ? 'object' :
      typeof value === 'boolean' ? 'boolean' : typeof value === 'number' ? 'number' : 'string';
    shape.push({ depth, kind, ...(name && { name }),
      ...(displayScalar(value) && { value }) });
    if (Array.isArray(value)) return value.every(item => visit(item, depth + 1));
    if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) {
        if (!visit((value as Record<string, unknown>)[key], depth + 1, key)) return false;
      }
    }
    return true;
  }
  return visit(parsed, 0) ? { state: 'ready', shape } : { state: 'tooLarge' };
}
