import semver from 'semver';
import { z } from 'zod';
import type { InstalledPackages } from '../skills/index.js';

const names = z.enum(['rnbox', '@rnbox/client', '@rnbox/test', '@rnbox/performance']);
const protocol = z.int().min(1).max(65535);
const modes = z.enum(['embedded', 'hosted']);
const supportedProtocol = { embedded: 7, hosted: 1 } as const;
const stable = z.string().max(64).regex(/^\d+\.\d+\.\d+$/).refine(v => semver.valid(v) === v);
const version = stable.refine(v => v !== '0.0.0');
const range = z.string().max(65).regex(/^[~^]?\d+\.\d+\.\d+$/).refine(v => !!semver.validRange(v));
const reasons = z.enum(['maintenance', 'bug-fix', 'profile-accuracy']);
export const channelName = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);

const release = z.strictObject({
  name: names, version, reason: reasons,
  baseline: z.strictObject({ buildId: z.string().regex(/^[a-f0-9]{64}$/), version }).optional(),
  clientRange: range.optional(),
  protocols: z.strictObject({ embedded: protocol, hosted: protocol }).optional(),
}).refine(p =>
  (p.name === '@rnbox/client') === (p.clientRange === undefined) &&
  (p.name === 'rnbox') === (p.protocols !== undefined) &&
  (p.reason !== 'profile-accuracy' || p.name === '@rnbox/performance')
);
export const releaseManifest = z.strictObject({
  schemaVersion: z.literal(1), channel: channelName,
  packages: z.array(release).min(1).max(4).refine(ps => new Set(ps.map(p => p.name)).size === ps.length),
});
export type ReleaseManifest = z.infer<typeof releaseManifest>;
export type ReleaseSnapshot =
  | { state: 'fresh', manifest: ReleaseManifest }
  | { state: 'unconfigured' | 'disabled' | 'pending' | 'stale' | 'unknown' };

const fact = z.strictObject({ mode: modes, protocol });
export type BridgeFact = z.infer<typeof fact>;
export type UpdateInput = { installed: InstalledPackages, bridge?: BridgeFact };
export type GetUpdateInput = (options: { connected: boolean }) => UpdateInput | Promise<UpdateInput>;

const issue = z.strictObject({
  package: names, code: z.enum(['missing', 'invalid', 'conflict', 'client-range', 'unknown-version',
    'major-change', 'incompatible-target']),
});
const item = z.strictObject({
  package: names, current: stable, target: version,
  rebuild: z.enum(['yes', 'no', 'unknown']),
  level: z.enum(['optional', 'recommended', 'required']),
  reason: z.enum([...reasons.options, 'protocol-mismatch', 'client-range']),
  operation: z.enum(['connect', 'profile', 'e2e']).optional(),
}).refine(i => (i.level === 'required') === !!i.operation);
export const updateReport = z.strictObject({
  state: z.enum(['unconfigured', 'disabled', 'pending', 'fresh', 'stale', 'unknown']),
  bridge: z.union([z.literal('unknown'), fact.extend({
    supported: protocol, state: z.enum(['compatible', 'incompatible']),
  })]),
  issues: z.array(issue).max(8), items: z.array(item).max(4),
});
export type UpdateReport = z.infer<typeof updateReport>;
type Name = z.infer<typeof names>;
type Release = ReleaseManifest['packages'][number];
const client = '@rnbox/client';

function checkBridge(value: BridgeFact | undefined): UpdateReport['bridge'] {
  const parsed = fact.safeParse(value);
  if (!parsed.success) return 'unknown';
  const expected = supportedProtocol[parsed.data.mode];
  return { ...parsed.data, supported: expected, state: parsed.data.protocol === expected ? 'compatible' : 'incompatible' };
}

// Only a complete stable release can replace the installed client and its dependents together.
function coordinated(installed: InstalledPackages, candidates: Release[]) {
  const target = candidates.find(p => p.name === client)?.version;
  if (!target) return false;
  return names.options.every(name => {
    if (name !== 'rnbox' && name !== client && installed[name].state === 'missing') return true;
    const p = candidates.find(p => p.name === name);
    return p?.version === target && (name === client || p.clientRange === target);
  });
}

function accepts(installed: InstalledPackages, p: Release) {
  const dependency = installed[client];
  if (p.name !== client)
    return dependency.state === 'installed' && semver.satisfies(dependency.version, p.clientRange!);
  return Object.values(installed).every(i =>
    i.state === 'missing' || (i.state === 'installed' && (!i.clientRange || semver.satisfies(p.version, i.clientRange))));
}

function rebuildFor(p: Release, live: UpdateReport['bridge'], joint: boolean) {
  const { protocols } = p;
  if (!protocols) return 'no';
  // Embedded also checks the CLI package version compiled into the native bridge.
  if (live !== 'unknown') return joint && live.mode === 'embedded' ? 'yes' : 'no';
  return joint || modes.options.some(m => protocols[m] !== supportedProtocol[m]) ? 'unknown' : 'no';
}

export function evaluateUpdates({ installed, bridge }: UpdateInput, snapshot: ReleaseSnapshot): UpdateReport {
  const live = checkBridge(bridge);
  const issues: UpdateReport['issues'] = [];
  const items: UpdateReport['items'] = [];
  const dependency = installed[client];
  const mismatch = new Set<Name>();
  for (const name of names.options) {
    const local = installed[name];
    if (local.state !== 'installed') {
      if (local.state !== 'missing' || name === 'rnbox' || name === client)
        issues.push({ package: name, code: local.state });
    } else if (local.clientRange && dependency.state === 'installed' &&
      !semver.satisfies(dependency.version, local.clientRange)) {
      issues.push({ package: name, code: 'client-range' });
      mismatch.add(name);
    }
  }
  const result = { state: snapshot.state, bridge: live, issues, items };
  if (snapshot.state !== 'fresh') return result;

  const candidates: (Release & { current: string })[] = [];
  for (const p of snapshot.manifest.packages) {
    const local = installed[p.name];
    if (local.state !== 'installed') continue;
    const baseline = local.version === '0.0.0'
      ? (p.baseline?.buildId === local.buildId ? p.baseline.version : undefined)
      : local.version;
    if (!baseline || !version.safeParse(baseline).success) {
      issues.push({ package: p.name, code: 'unknown-version' });
      continue;
    }
    if (!semver.gt(p.version, baseline)) continue;
    if (semver.major(p.version) !== semver.major(baseline)) {
      issues.push({ package: p.name, code: 'major-change' });
      continue;
    }
    if (p.protocols && live !== 'unknown' && p.protocols[live.mode] !== live.protocol) {
      issues.push({ package: p.name, code: 'incompatible-target' });
      continue;
    }
    candidates.push({ ...p, current: local.version });
  }

  const joint = snapshot.manifest.channel === 'stable' && coordinated(installed, candidates);
  if (joint) candidates.sort((a, b) => names.options.indexOf(a.name) - names.options.indexOf(b.name));
  for (const p of candidates) {
    if (!joint && !accepts(installed, p)) {
      issues.push({ package: p.name, code: 'incompatible-target' });
      continue;
    }
    const change = { package: p.name, current: p.current, target: p.version,
      rebuild: rebuildFor(p, live, joint) } as const;
    if (p.protocols && live !== 'unknown' && live.state === 'incompatible') {
      items.push({ ...change, level: 'required', reason: 'protocol-mismatch', operation: 'connect' });
    } else if (mismatch.has(p.name)) {
      const operation = p.name === '@rnbox/performance' ? 'profile' : p.name === '@rnbox/test' ? 'e2e' : 'connect';
      items.push({ ...change, level: 'required', reason: 'client-range', operation });
    } else {
      items.push({ ...change, level: p.reason === 'maintenance' ? 'optional' : 'recommended', reason: p.reason });
    }
  }
  // Keep the installed client when other proposed upgrades need it, regardless of feed order.
  const proposed = items.find(i => i.package === client);
  if (proposed && snapshot.manifest.packages.some(p => p.clientRange && items.some(i => i.package === p.name) &&
    !semver.satisfies(proposed.target, p.clientRange))) {
    items.splice(items.indexOf(proposed), 1);
    issues.push({ package: client, code: 'incompatible-target' });
  }
  return updateReport.parse(result);
}
