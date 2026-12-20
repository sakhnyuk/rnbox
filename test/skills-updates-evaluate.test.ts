import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installedFixture } from './skills-fixture.js';
import { evaluateUpdates, releaseManifest, updateReport, type UpdateInput } from '../src/updates/index.js';

const buildId = 'b'.repeat(64);
const installed = { state: 'installed', version: '1.0.0', buildId } as const;
const input: UpdateInput = { installed: {
  ...installedFixture(), '@rnbox/test': { state: 'missing' },
} };
const sdk = { name: '@rnbox/performance', version: '1.1.0', clientRange: '^1.0.0', reason: 'profile-accuracy' };
const cli = { ...sdk, name: 'rnbox', reason: 'maintenance', protocols: { embedded: 3, hosted: 1 } };
const manifest = { schemaVersion: 1, channel: 'stable', packages: [sdk] };
function evaluate(packages: unknown[], data = input) {
  return evaluateUpdates(data, { state: 'fresh', manifest: releaseManifest.parse({ ...manifest, packages }) });
}

test('strict release data excludes instructions, unsupported versions, ranges and remote severity', () => {
  for (const change of [
    { schemaVersion: 0 }, { channel: '../stable' }, { packages: [] }, { packages: [sdk, sdk] },
    ...[{ reason: 'run this' }, { name: 'another' }, { version: '1.2.3-rc' }, { version: '0.0.0' },
      { clientRange: '1 || *' }, { level: 'required' }, { text: 'run' }, { protocols: cli.protocols }]
      .map(extra => ({ packages: [{ ...sdk, ...extra }] })),
  ]) assert.equal(releaseManifest.safeParse({ ...manifest, ...change }).success, false);
  assert.equal(updateReport.safeParse({ ...evaluate([sdk]), text: 'run' }).success, false);
});

test('only fresh metadata recommends installed packages, without inferring native access', () => {
  const result = evaluate([sdk, cli, { ...sdk, name: '@rnbox/test', reason: 'bug-fix' }]);
  assert.equal(result.bridge, 'unknown');
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.items, [
    { package: sdk.name, current: '1.0.0', target: '1.1.0', reason: sdk.reason, level: 'recommended', rebuild: 'no' },
    { package: cli.name, current: '1.0.0', target: '1.1.0', reason: cli.reason, level: 'optional', rebuild: 'unknown' },
  ]);
  const withPolicy = { ...input, testData: false };
  assert.deepEqual(evaluate([sdk, cli], withPolicy), result);
  for (const state of ['unconfigured', 'disabled', 'stale', 'unknown', 'pending'] as const)
    assert.deepEqual(evaluateUpdates(input, { state }), { state, bridge: 'unknown', issues: [], items: [] });
});

test('unknown builds, prereleases, major changes, non-upgrades and conflicting packages', () => {
  for (const version of ['0.0.0', '1.0.0-beta.1', '1.1.0', '1.2.0']) {
    const custom = { installed: { ...input.installed, '@rnbox/performance': { ...installed, version } } };
    assert.deepEqual(evaluate([sdk], custom).items, []);
  }
  const zero = { installed: { ...input.installed, '@rnbox/performance': { ...installed, version: '0.0.0' } } };
  const mapped = { ...sdk, baseline: { version: '1.0.0', buildId } };
  assert.equal(evaluate([mapped], zero).items[0]?.current, '0.0.0');
  assert.deepEqual(evaluate([{ ...mapped, baseline: { ...mapped.baseline, buildId: 'a'.repeat(64) } }], zero).items, []);
  const conflict = evaluate([sdk], { installed: { ...input.installed, '@rnbox/performance': { state: 'conflict' } } });
  assert.deepEqual(conflict.items, []);
  assert.equal(conflict.issues[0]?.code, 'conflict');
  assert.equal(evaluate([{ ...sdk, version: '2.0.0' }]).issues[0]?.code, 'major-change');
});

test('local dependency constraints apply offline and to both directions of a proposed SDK upgrade', () => {
  const data = { installed: { ...input.installed, '@rnbox/performance': { ...installed, clientRange: '~1.1.0' } } };
  const client = { name: '@rnbox/client', version: '1.2.0', reason: 'maintenance' };
  assert.deepEqual(evaluateUpdates(data, { state: 'unconfigured' }).issues,
    [{ package: sdk.name, code: 'client-range' }]);
  assert.deepEqual(evaluate([client, { ...sdk, clientRange: '^2.0.0' }], data).items, []);
  assert.deepEqual(evaluate([sdk], data).items, [
    { package: sdk.name, current: '1.0.0', target: '1.1.0', level: 'required', reason: 'client-range',
      operation: 'profile', rebuild: 'no' },
  ]);
});

test('opt-in and baseline Embedded handshakes are supported without recommending a protocol migration', () => {
  for (const protocol of [2, 3, 4]) {
    const live = { ...input, bridge: { mode: 'embedded', protocol } } as const;
    const release = { ...cli, protocols: { embedded: protocol, hosted: 1 } };
    assert.deepEqual(evaluateUpdates(live, { state: 'disabled' }).bridge,
      { ...live.bridge, supported: protocol, state: 'compatible' });
    assert.equal(evaluate([release], live).items[0]?.level, 'optional');
    const other = { ...release, protocols: { embedded: protocol === 2 ? 3 : 2, hosted: 1 } };
    assert.deepEqual(evaluate([other], live).items, []);
  }
});

test('only confirmed protocol mismatch with a proven remedy requires an update to connect', () => {
  const embedded = { ...input, bridge: { mode: 'embedded', protocol: 5 } } as const;
  const hosted = { ...input, bridge: { mode: 'hosted', protocol: 1 } } as const;
  assert.deepEqual(evaluateUpdates(embedded, { state: 'disabled' }).bridge,
    { ...embedded.bridge, supported: 2, state: 'incompatible' });
  assert.deepEqual(evaluate([{ ...cli, protocols: { embedded: 5, hosted: 1 } }], embedded).items, [
    { package: 'rnbox', current: '1.0.0', target: '1.1.0', level: 'required', reason: 'protocol-mismatch',
      operation: 'connect', rebuild: 'no' },
  ]);
  assert.deepEqual(evaluate([cli], embedded).items, []);
  assert.equal(evaluate([cli], hosted).items[0]?.level, 'optional');
  assert.equal(evaluate([cli], { ...input, bridge: { mode: 'embedded', protocol: 0 } }).bridge, 'unknown');
});

test('individually valid updates must not produce a conflicting set after a combined upgrade', () => {
  const client = { name: '@rnbox/client', version: '1.2.0', reason: 'maintenance' };
  for (const packages of [[client, { ...sdk, clientRange: '~1.0.0' }], [{ ...sdk, clientRange: '~1.0.0' }, client]]) {
    const result = evaluate(packages);
    assert.deepEqual(result.items.map(i => i.package), [sdk.name]);
    assert.deepEqual(result.issues, [{ package: '@rnbox/client', code: 'incompatible-target' }]);
  }
});

test('a CLI clientRange fix cannot guarantee no rebuild when the protocol changes and no bridge is known', () => {
  const data = { installed: { ...input.installed, rnbox: { ...installed, clientRange: '^2.0.0' } } };
  assert.equal(evaluate([cli], data).items[0]?.rebuild, 'unknown');
});
