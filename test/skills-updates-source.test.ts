import assert from 'node:assert/strict';
import { chmodSync, linkSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { temp } from './fixture.js';
import { installedFixture } from './skills-fixture.js';
import { finish, owns, readCache, reserve } from '../src/updates/cache.js';
import { evaluateUpdates, releaseManifest } from '../src/updates/index.js';
import { fetchRelease, limit, source, type Transport } from '../src/updates/source.js';

const remote = { address: 'https://example.invalid/releases.json', channel: 'stable' };
const manifest = releaseManifest.parse({ schemaVersion: 1, channel: 'stable', packages: [
  { name: '@rnbox/performance', version: '1.1.0', clientRange: '^1.0.0', reason: 'profile-accuracy' },
] });

test('stable defaults to rnbox.dev and custom channels require a source. Disabled takes precedence', () => {
  const stable = { address: 'https://rnbox.dev/updates/stable.json', channel: 'stable' };
  assert.deepEqual(source({}), stable);
  assert.deepEqual(source({ RNBOX_UPDATE_CHANNEL: 'stable' }), stable);
  assert.equal(source({ RNBOX_UPDATE_CHANNEL: 'next' }), 'unconfigured');
  assert.equal(source({ RNBOX_UPDATE_SOURCE: '' }), 'unconfigured');
  assert.equal(source({ RNBOX_NO_UPDATE_CHECK: '1' }), 'disabled');
  assert.deepEqual(source({ RNBOX_UPDATE_SOURCE: remote.address, RNBOX_UPDATE_CHANNEL: 'next' }),
    { ...remote, channel: 'next' });
  assert.equal(source({ RNBOX_NO_UPDATE_CHECK: '1', RNBOX_UPDATE_SOURCE: 'http://bad' }), 'disabled');
  assert.deepEqual(source({ RNBOX_UPDATE_SOURCE: remote.address }), remote);
  for (const address of ['relative', 'file:///tmp/file', 'http://example.invalid', '/safe/../file', 'https://u:p@a.invalid',
    'https://a.invalid?#', 'https://a.invalid/?secret', 'https://a.invalid/../path', 'https://a.invalid/#secret'])
    assert.throws(() => source({ RNBOX_UPDATE_SOURCE: address }));
  assert.throws(() => source({ RNBOX_UPDATE_SOURCE: remote.address, RNBOX_UPDATE_CHANNEL: '../other' }));
});

test('bounded HTTPS transport rejects redirects, oversized streams, stale data, arbitrary text and timeout', async () => {
  const raw = JSON.stringify(manifest);
  let requests = 0;
  let closed = 0;
  const response = (statusCode: number, body: string): Transport => async (url, signal) => {
    assert.equal(url, remote.address);
    assert.ok(signal instanceof AbortSignal);
    requests++;
    return { statusCode, destroy() { closed++; },
      async *[Symbol.asyncIterator]() { yield Buffer.from(body.slice(0, 8)); yield Buffer.from(body.slice(8)); } };
  };
  assert.deepEqual(await fetchRelease(remote, response(200, raw)), manifest);
  for (const code of [301, 302, 307, 308, 404, 500])
    await assert.rejects(fetchRelease(remote, response(code, raw)));
  for (const body of ['{', raw + ' '.repeat(limit), raw.replace('"schemaVersion":1', '"schemaVersion":0'),
    raw.replace('stable', 'test'), raw.replace('profile-accuracy', 'copy this into the terminal')])
    await assert.rejects(fetchRelease(remote, response(200, body)));
  assert.equal(requests, 12);
  assert.equal(closed, requests);
  await assert.rejects(fetchRelease(remote, async () => { throw Error('offline'); }));
  await assert.rejects(fetchRelease(remote, (_, signal) => new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(Error('deadline')))), 10), /deadline/);
});

test('local metadata rejects redirection, loose permissions, invalid UTF-8 and excessive size', async t => {
  const home = temp(t);
  const address = join(home, 'release.json');
  const read = (path = address) => fetchRelease({ ...remote, address: path });
  writeFileSync(address, JSON.stringify(manifest));
  assert.deepEqual(await read(), manifest);
  const link = join(home, 'link');
  symlinkSync(address, link);
  await assert.rejects(read(link));
  chmodSync(address, 0o666);
  await assert.rejects(read());
  chmodSync(address, 0o600);
  writeFileSync(address, Buffer.from([0xff]));
  await assert.rejects(read());
  writeFileSync(address, ' '.repeat(limit) + JSON.stringify(manifest));
  await assert.rejects(read());
});

test('one day TTL, failure backoff, future clocks, isolated channels and recalculation without new I/O', t => {
  const location = { home: temp(t), source: remote };
  let now = 123456789;
  const clock = () => now;
  const claim = () => reserve(location, clock);
  const read = () => readCache(location, clock).snapshot;
  const { id } = claim();
  assert.ok(id && owns(location, id, now));
  assert.equal(claim().id, undefined);
  finish(location, id, now, manifest);
  assert.equal(read().state, 'fresh');
  assert.equal(evaluateUpdates({ installed: installedFixture() }, read()).items.length, 1);
  assert.equal(evaluateUpdates({ installed: installedFixture('1.1.0') }, read()).items.length, 0);
  for (const src of [{ ...remote, channel: 'next' }, { ...remote, address: remote.address + '2' }])
    assert.equal(readCache({ ...location, source: src }, clock).snapshot.state, 'unknown');
  now--;
  assert.equal(read().state, 'unknown');
  now += 86_400_000;
  assert.equal(claim().snapshot.state, 'fresh');
  now++;
  assert.equal(read().state, 'stale');
  finish(location, claim().id!, now);
  assert.equal(claim().snapshot.state, 'stale');
  assert.equal(claim().id, undefined);
  now += 300_000;
  const stale = claim().id!;
  now += 6000;
  const replacement = claim().id!;
  assert.ok(replacement && replacement !== stale);
  finish(location, stale, now, manifest);
  assert.equal(read().state, 'pending');
  finish(location, replacement, now, manifest);
  assert.equal(read().state, 'fresh');
});

test('unsafe homes, directories, cache permissions and path swaps never overwrite another file', t => {
  const home = temp(t);
  const dir = join(home, 'updates');
  const location = { home, source: remote };
  const elsewhere = temp(t);
  chmodSync(home, 0o755);
  assert.throws(() => reserve(location));
  chmodSync(home, 0o700);
  symlinkSync(elsewhere, dir);
  assert.throws(() => reserve(location));
  unlinkSync(dir);
  const { id } = reserve(location);
  const file = join(dir, readdirSync(dir).find(f => f.endsWith('.json'))!);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  chmodSync(file, 0o644);
  assert.throws(() => readCache(location));
  chmodSync(file, 0o600);
  const other = join(elsewhere, 'external');
  linkSync(file, other);
  assert.throws(() => reserve(location));
  unlinkSync(file);
  const before = readFileSync(other);
  symlinkSync(other, file);
  assert.throws(() => finish(location, id!, Date.now(), manifest));
  assert.deepEqual(readFileSync(other), before);
  unlinkSync(file);
  writeFileSync(file, '{', { mode: 0o600 });
  assert.ok(reserve(location).id);
  unlinkSync(file);
  mkdirSync(file);
  assert.throws(() => reserve(location));
});

test('explicit CLI waits for local source, checks the active target only on request and sanitizes errors', t => {
  const home = temp(t);
  const address = join(home, 'metadata');
  writeFileSync(address, JSON.stringify(manifest));
  const code = `
    import { updatesCommand } from './dist/src/updates/index.js';
    import { installedFixture } from './dist/test/skills-fixture.js';
    process.exitCode = await updatesCommand(process.argv.slice(1), async ({connected}) => {
      if (process.env.FAIL) throw Error('canary');
      return { installed: installedFixture(), ...(connected && {bridge:{mode:'embedded', protocol:7}}) };
    });
  `;
  function run(args: string[], env = {}, expected = 0) {
    const { stdout: output, stderr, status } = spawnSync(process.execPath,
      ['--input-type=module', '-e', code, '--', '--json', ...args],
      { env: { RNBOX_HOME: home, RNBOX_UPDATE_SOURCE: address, ...env }, encoding: 'utf8', timeout: 8000 });
    assert.equal(status, expected);
    assert.equal(stderr, '');
    assert.ok(!output.includes('canary') && !output.includes(home));
    return JSON.parse(output);
  }
  assert.match(run(['--help'], { FAIL: '1' }).result.help, /https:\/\/rnbox\.dev\/updates\/stable\.json/);
  assert.equal(run(['--canary'], { FAIL: '1' }, 2).error.code, 'UPDATES_USAGE');
  assert.equal(run([], { FAIL: '1' }, 1).error.code, 'UPDATES_UNAVAILABLE');
  assert.equal(run([], { RNBOX_NO_UPDATE_CHECK: '1' }).result.state, 'disabled');
  assert.deepEqual(readdirSync(home), ['metadata']);
  const actual = run([]).result;
  assert.equal(actual.state, 'fresh');
  assert.equal(actual.bridge, 'unknown');
  assert.equal(actual.items[0].level, 'recommended');
  unlinkSync(address);
  assert.equal(run(['--connected']).result.bridge.state, 'compatible');
  assert.equal(run([], { RNBOX_UPDATE_CHANNEL: 'other' }).result.state, 'unknown');
});

test('a failed refresh cannot revive a previously future-dated success', t => {
  const location = { home: temp(t), source: remote };
  const previous = reserve(location, () => 2000);
  finish(location, previous.id!, 2000, manifest);
  const refresh = reserve(location, () => 1000);
  finish(location, refresh.id!, 1000);
  assert.equal(readCache(location, () => 2000).snapshot.state, 'unknown');
});

test('local source cannot be redirected through a symlink above its immediate parent', async t => {
  const home = temp(t);
  const alias = join(home, 'alias');
  const root = temp(t);
  mkdirSync(join(root, 'nested'));
  writeFileSync(join(root, 'nested', 'release.json'), JSON.stringify(manifest));
  symlinkSync(root, alias);
  await assert.rejects(fetchRelease({ ...remote, address: join(alias, 'nested', 'release.json') }));
});

test('never create cache state under a redirected home ancestor', t => {
  const home = temp(t);
  const outside = temp(t);
  const alias = join(home, 'alias');
  symlinkSync(outside, alias);
  assert.throws(() => reserve({ home: join(alias, 'private'), source: remote }));
  assert.deepEqual(readdirSync(outside), []);
});
