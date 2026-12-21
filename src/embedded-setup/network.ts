import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { resolve } from 'node:path';
import { networkPolicy, networkLimits, traceLimits, type NetworkPolicy } from '@rnbox/client';
import { EMBEDDED_VERSION } from '@rnbox/client/embedded';
import { hash, SetupError } from './changes.js';
import { traceGrants, type InstallPlan, type Policy } from './contracts.js';

const maxBytes = 256 * 1024;

// JSON.parse keeps only the last value of a repeated key. Scan the already
// valid JSON, consuming complete strings so quoted punctuation is harmless.
function uniqueKeys(text: string) {
  const objects: Set<string>[] = [];
  for (const [token, colon] of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}]/g)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (colon) {
      const keys = objects.at(-1)!;
      const key = JSON.parse(token.slice(0, -colon.length));
      if (keys.has(key)) throw Error();
      keys.add(key);
    }
  }
}

export function readNetwork(file: string) {
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > maxBytes) throw Error();
      const bytes = Buffer.alloc(info.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const n = readSync(fd, bytes, length, bytes.length - length, null);
        if (!n) break;
        length += n;
      }
      if (length !== info.size) throw Error();
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
      const parsed = JSON.parse(text);
      uniqueKeys(text);
      return { networkInspector: networkPolicy.parse(parsed), networkSource: hash(JSON.stringify([resolve(file), text])) };
    } finally { closeSync(fd); }
  } catch {
    throw new SetupError('INVALID_NETWORK_POLICY',
      'Check route permissions and the local UTF-8 JSON file. The file limit is 256 KiB with one profile of up to 32 KiB.');
  }
}

function scope(profile: NetworkPolicy, capabilities: Policy['capabilities']) {
  const policy = { capabilities, testData: false, networkInspector: profile };
  const grants = traceGrants(policy);
  const { routes } = profile;
  const counts = (side: 'request' | 'response') => ({
    headers: routes.reduce((sum, r) => sum + r[side].headers.length, 0),
    pointers: routes.reduce((sum, r) => sum + r[side].pointers.length, 0),
  });
  return {
    ...((grants.correlation.routes || grants.transport.routes) && { extensions: grants, traceLimits }),
    bridgeVersion: EMBEDDED_VERSION, build: 'Debug', source: 'xhr', capture: 'explicit-start',
    fingerprint: hash(JSON.stringify(profile)),
    origins: new Set(routes.map(r => r.origin)).size, routes: routes.length,
    methods: [...new Set(routes.flatMap(r => r.methods))],
    templates: routes.filter(r => r.path.includes('/:')).length,
    query: routes.reduce((sum, r) => sum + r.query.length, 0),
    request: counts('request'), response: counts('response'), limits: networkLimits,
  };
}

function permissions({ capabilities, testData }: Policy) {
  return { capabilities, testData };
}

export function publicPolicy(policy: Policy) {
  return { policy: permissions(policy), ...(policy.networkInspector && { networkInspector: scope(policy.networkInspector, policy.capabilities) }) };
}

export function publicPlan(plan: InstallPlan) {
  const { platform, operations, testData, networkInspector } = plan.request;
  if (!networkInspector) return plan;
  const { adapter } = plan;
  return {
    ...plan, request: { platform, operations, testData }, networkInspector: scope(networkInspector, plan.reasons.map(r => r.capability)),
    adapter: adapter && { ...adapter, policy: permissions(adapter.policy) },
  };
}
