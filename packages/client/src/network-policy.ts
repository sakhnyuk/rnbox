import { z } from 'zod';
import { extensions } from './network-trace.js';

export const networkLimits = Object.freeze({
  defaultDurationMs: 60_000, maxDurationMs: 300_000, retentionMs: 300_000,
  rows: 100, changes: 400, historyBytes: 2 * 1024 * 1024, bodyBytes: 65536,
  previewBytes: 4096, headers: 64, readers: 4, frames: 8, stackDepth: 48,
  responseBytes: 256 * 1024, depth: 16, keys: 1024, stringBytes: 4096,
  pageSize: 25,
});
export const policyName = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const methods = ['GET', 'HEAD', 'POST', 'DELETE', 'PUT', 'PATCH', 'OPTIONS'];
const grantedMethod = z.string().refine(s => methods.includes(s));
export const httpMethod = z.string().refine(s => s === 'OTHER' || methods.includes(s));

function permitted(name: string) {
  const compact = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return !/auth|cookie|token|password|passwd|secret|apikey|session|credential|privatekey|accesskey|bearer|csrf|xsrf|signature|passphrase|^pin$|^pwd$|^key$|^jwt$|^sid$/.test(compact)
    && !['__proto__', 'prototype', 'constructor', 'tojson'].includes(name.toLowerCase());
}
export const queryName = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/).refine(permitted);
export const headerName = z.string().regex(/^[a-z0-9-]{1,64}$/).refine(permitted);
export const jsonPointer = z.string().max(512).refine(value => {
  const parts = value.split('/');
  return parts.shift() === '' && parts.length > 0 && parts.length <= networkLimits.depth &&
    parts.every(part => /^(?:[A-Za-z0-9_.-]|~[01]){1,64}$/.test(part) &&
      permitted(part.replaceAll('~1', '/').replaceAll('~0', '~')));
});
function unique<T extends z.ZodType<string>>(item: T, max: number, min = 0) {
  return z.array(item).min(min).max(max).refine(values => new Set(values).size === values.length);
}
const direction = z.strictObject({
  headers: unique(headerName, networkLimits.headers),
  pointers: unique(jsonPointer, 64),
});
const origin = z.string().max(256).refine(value => {
  if (!/^https?:\/\/[a-z0-9.-]+(?::[0-9]+)?$/.test(value)) return false;
  const parsed = URL.parse(value);
  return parsed?.origin === value && parsed.hostname.split('.').every(label =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
});
function validPath(path: string, template: boolean) {
  if (!path) return false;
  if (path === '/') return true;
  const parts = path.split('/');
  return parts.shift() === '' && parts.length <= 32 && parts.every(part =>
    (template && /^:[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(part)) ||
    (/^[a-zA-Z0-9._~-]{1,128}$/.test(part) && part !== '.' && part !== '..'));
}
const route = z.strictObject({
  origin, methods: unique(grantedMethod, 16, 1),
  path: z.string().max(512).refine(path => validPath(path, true)),
  query: unique(queryName, 64), request: direction, response: direction,
});

// A parameter covers exactly one non-empty segment. Never use route order as precedence.
function overlap(left: string, right: string) {
  if (left === '/' || right === '/') return left === right;
  const a = left.split('/');
  const b = right.split('/');
  return a.length === b.length && a.every((part, i) =>
    part === b[i] || part.startsWith(':') || b[i]!.startsWith(':'));
}
export const networkPolicy = z.strictObject({
  name: policyName, routes: z.array(route).min(1).max(32),
}).refine(({ routes }) => routes.every((r, i) => !routes.slice(0, i).some(other =>
  r.origin === other.origin && r.methods.some(method => other.methods.includes(method)) && overlap(r.path, other.path))))
  .refine(value => Buffer.byteLength(JSON.stringify(value)) <= 32768);
const routeV4 = route.extend({ extensions: extensions.optional() });
export const networkPolicyV4 = networkPolicy.safeExtend({ routes: z.array(routeV4).min(1).max(32) })
  .refine(p => p.routes.some(r => r.extensions !== undefined));
export type NetworkPolicy = z.infer<typeof networkPolicyV4>;

// Match the original spelling before URL normalization could remove dot segments or credentials.
// Opening a request and authorizing its response must resolve to the same installed rule.
export function networkRoute(policy: NetworkPolicy, method: string, url: string) {
  if (url.length > 8192 || /[\\#\x00-\x20\x7f]/.test(url)) return;
  const query = url.indexOf('?');
  if (query >= 0 && url.includes(';', query)) return;
  const address = query < 0 ? url : url.slice(0, query);
  const parts = /^(https?:\/\/[^/]+)(\/.*)?$/.exec(address!);
  if (!parts) return;
  const path = parts[2] ?? '/';
  if (path.length > 512 || !validPath(path, false)) return;
  const matches = policy.routes.filter(r =>
    r.origin === parts[1] && r.methods.includes(method) && overlap(r.path, path));
  return matches.length === 1 ? matches[0] : undefined;
}

export function networkResponseRoute(policy: NetworkPolicy, method: string, url: string, finalUrl: string | undefined) {
  if (!finalUrl) return;
  const rule = networkRoute(policy, method, url);
  return rule && rule === networkRoute(policy, method, finalUrl) ? rule : undefined;
}

export const safeNetworkUrl = z.string().max(768).refine(value => {
  const parts = /^(https?:\/\/[^/]+)(\/.*)$/.exec(value);
  return !!parts && origin.safeParse(parts[1]).success && parts[2]!.length <= 512 && validPath(parts[2]!, true);
});
