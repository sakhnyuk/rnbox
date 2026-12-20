import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { cached, cacheEntries, cacheRoot, hold, type BuildReport } from '../src/build/cache.js';
import { temp } from './fixture.js';

const inputs = { platform: 'android', modules: '{}' };
const appId = 'local.rnbox.host';
const use = async (report: BuildReport) => report;
async function apk(_: string, out: string) {
  writeFileSync(join(out, 'host.apk'), 'binary');
  return { appId, relativePath: 'host.apk' };
}

test('builds serialize, verify on read, explain misses and protect active artifacts from prune', async t => {
  const root = cacheRoot(temp(t));
  let count = 0;
  const build = () => cached(root, inputs, async (work, out) => {
    count++;
    return apk(work, out);
  }, use);
  const [first, second] = await Promise.all([build(), build()]);
  assert.equal(count, 1);
  assert.equal(first.key, second.key);
  assert.equal(second.cache, 'hit');
  const release = hold(root, first.key, 'device');
  try {
    assert.throws(() => hold(root, first.key, 'device'), /устройстве/);
    assert.equal((await cacheEntries(root, true))[0]?.status, 'active');
    assert.equal((await build()).cache, 'hit');
    writeFileSync(first.artifact, 'broken');
    await assert.rejects(build(), /используется/);
  } finally { release(); }
  assert.equal((await cacheEntries(root, false))[0]?.status, 'corrupt');
  assert.match((await build()).reason, /Повреждён/);
  assert.equal(count, 2);
  const other = await cached(root, { ...inputs, ndk: 'new' }, apk, use);
  assert.match(other.reason, /ndk/);
  assert.equal((await cacheEntries(root, true)).length, 2);
  assert.equal((await cacheEntries(root, false)).length, 0);
});

test('failed, cancelled and escaping builds do not publish partial results or retain locks', async t => {
  const root = cacheRoot(temp(t));
  await assert.rejects(cached(root, inputs, async (work, out) => {
    await apk(work, out);
    throw Error('failed');
  }, use), /failed/);
  await assert.rejects(cached(root, inputs, async () => ({ appId, relativePath: '../outside.apk' }), use));
  const cancel = new AbortController();
  await assert.rejects(cached(root, inputs, async (work, out) => {
    cancel.abort();
    return apk(work, out);
  }, use, cancel.signal));
  assert.deepEqual(readdirSync(root), ['locks']);
  await cached(root, inputs, apk, async report => {
    assert.equal((await cacheEntries(root, true))[0]?.status, 'busy');
    return report;
  });
  assert.equal((await cacheEntries(root, false))[0]?.status, 'ready');
});

test('app directory integrity includes permissions, nested files and link targets', async t => {
  const root = cacheRoot(temp(t));
  const build = () => cached(root, { ...inputs, platform: 'ios' }, async (_, out) => {
    const dir = join(out, 'Host.app');
    mkdirSync(dir);
    writeFileSync(join(dir, 'Host'), 'binary', { mode: 0o755 });
    symlinkSync('Host', join(dir, 'link'));
    return { appId, relativePath: 'Host.app' };
  }, use);
  const first = await build();
  assert.equal((await build()).cache, 'hit');
  chmodSync(join(first.artifact, 'Host'), 0o644);
  assert.equal((await build()).cache, 'miss');
  symlinkSync('../manifest.json', join(first.artifact, 'escape'));
  assert.equal((await build()).cache, 'miss');
});

test('prune removes abandoned staging directories, never an in-flight build', async t => {
  const root = cacheRoot(temp(t));
  const key = 'a'.repeat(64);
  const work = join(root, '.work-' + key);
  mkdirSync(work);
  mkdirSync(join(root, '.work-unrelated'));
  assert.deepEqual(await cacheEntries(root, false), [{ key, status: 'incomplete' }]);
  assert.deepEqual(await cacheEntries(root, true), [{ key, status: 'removed' }]);
  assert.deepEqual(readdirSync(root).sort(), ['.work-unrelated', 'locks']);
  await cached(root, inputs, async (dir, out) => {
    assert.equal((await cacheEntries(root, true))[0]?.status, 'busy');
    return apk(dir, out);
  }, use);
});

test('cache rejects a product whose application ID belongs to a different mode', async t => {
  const root = cacheRoot(temp(t));
  await assert.rejects(cached(root, { ...inputs, host: 'injected' }, apk, use));
  const injected = async (work: string, out: string) => ({ ...await apk(work, out), appId: 'local.rnbox.injected' });
  await assert.rejects(cached(root, { ...inputs, host: 'managed' }, injected, use));
  const result = await cached(root, { ...inputs, host: 'injected' }, injected, use);
  assert.equal(result.appId, 'local.rnbox.injected');
});
