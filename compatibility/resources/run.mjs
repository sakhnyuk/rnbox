import { isDeepStrictEqual as equal } from 'node:util';
import { z } from 'zod';
import { hostAppId } from '../../dist/src/build/hosts.js';
import { digest, token } from '../hosts/evidence.mjs';
import { check } from '../sessions.mjs';

export function identify(data, start, platform, host) {
  const { profile, hash, versions, nonce, count } = data;
  check(['android', 'ios'].includes(platform) && ['injected', 'managed'].includes(host) &&
    (profile !== 'relay-module' || host === 'injected'), 'WRONG_MODE');
  check(start.ok && start.op === 'start' && start.platform === platform && start.appId === hostAppId[host] &&
    start.host?.selected === host && start.host.requested === host, 'WRONG_START');
  for (const name of ['@react-native-async-storage/async-storage', 'react-native-mmkv', 'react-native-nitro-modules']) {
    check(start.modules?.[name] === versions[name], 'MODULE_MISMATCH');
  }
  return { platform, host, profile, hash, count, nonce, versions, key: digest.parse(start.key),
    hostRunId: token.parse(start.hostRunId), device: token.parse(start.device), adapter: token.parse(start.adapterVersion) };
}

export function resume(identity, prior) {
  check(prior.phase === 'run' && prior.stage === 'complete' && prior.failed === false &&
    prior.cleanup?.length === 0 && prior.hostRunId !== identity.hostRunId, 'INCOMPLETE_SEED');
  token.parse(prior.hostRunId);
  for (const [key, value] of Object.entries(identity)) {
    check(key === 'hostRunId' || equal(prior[key], value), 'WRONG_PREVIOUS_RUN');
  }
  const last = prior.steps.at(-1);
  check(last?.stage === 'seed' && last.action === 'write' && last.expected === prior.seed &&
    last.observed.asyncStorage === prior.seed, 'NO_SEED');
  const writes = prior.steps.filter(step => step.action === 'write');
  check(writes.every((step, i) => step.expected === 'v' + (i + 1)), 'INVALID_WRITE_SEQUENCE');
  return { writes: writes.length, seed: z.string().regex(/^v[1-9]\d{0,8}$/).parse(prior.seed),
    hits: z.int().min(1).max(prior.steps.length).parse(prior.hits),
    port: z.int().min(1024).max(65535).parse(prior.port), hostRunId: prior.hostRunId };
}
