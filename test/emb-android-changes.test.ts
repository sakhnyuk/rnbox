import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, realpathSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { analyzeEmbedded, planEmbedded } from '../src/embedded-setup/index.js';
import { fixture } from './emb-setup-fixture.js';

type Change = { path: string; before: string | null; after: string };
const { nativeChanges }: { nativeChanges(input: unknown): Promise<Change[]> } =
  await import(resolve('experiments/embedded/android/index.mjs'));

async function setup(t: TestContext) {
  const f = fixture(t);
  const project = realpathSync(f.root);
  const before = f.read(f.application).replace('apply {', 'apply { add(Existing()) // preserve');
  f.file(f.application, before);
  const { adapter } = planEmbedded(await analyzeEmbedded({ project }), {
    platform: 'android', operations: ['fill', 'owners'], testData: true,
  });
  assert.ok(adapter);
  const installation = { version: 1, platform: 'android', projectRoot: project, installationId: randomUUID(), policy: adapter.policy };
  const connection = { port: 18475, token: 'a'.repeat(64), serverToken: 'b'.repeat(64) };
  return { ...f, input: { project, adapter, installation, connection }, before };
}

const dir = 'android/app/src/debug/java/org/example/';
test('Android changes use namespace, preserve existing packages and never apply the plan', async t => {
  const { input, before, read, application } = await setup(t);
  const changes = await nativeChanges(input);
  assert.deepEqual(changes, await nativeChanges(input));
  assert.deepEqual(changes.map(c => c.path), [application, dir + 'RNBoxEmbedded.kt', dir + 'RNBoxConnection.kt']);
  assert.equal(read(application), before);
  const registration = changes[0]!;
  assert.equal(registration.before, before);
  assert.match(registration.after, /org\.example\.BuildConfig\.DEBUG/);
  assert.match(registration.after, /"org\.example\.RNBoxEmbeddedPackage"/);
  assert.equal(registration.after.replace(/\n *\/\/ RNBoxEmbedded begin[^]*?\/\/ RNBoxEmbedded end\n/, ''), before);
  for (const c of changes.slice(1)) {
    assert.equal(c.before, null);
    assert.ok(!existsSync(join(input.project, c.path)));
    assert.match(c.after, /^package org\.example\n/);
  }
  for (const secret of [input.connection.token, input.connection.serverToken]) {
    assert.deepEqual(changes.map(c => c.after.includes(secret)), [false, false, true]);
  }
  assert.match(changes[2]!.after, /listOf\("inspect", "fill", "owners"\)/);
});

test('Android refuses stale plans, foreign paths and incoherent profiles with a safe error', async t => {
  const { input, file, application, before } = await setup(t);
  const { adapter, connection, installation } = input;
  const reject = (patch: object) => assert.rejects(nativeChanges({ ...input, ...patch }), { message: 'INVALID_ANDROID_INPUT' });
  for (const native of [{ namespace: 'other.app' }, { application: '../app.kt' }, { debugSources: '/tmp' }])
    await reject({ adapter: { ...adapter, native: { ...adapter.native, ...native } } });
  for (const changes of [{ platform: 'ios' }, { installationId: 'bad' }, { projectRoot: '/' }, { policy: { ...adapter.policy, testData: false } }])
    await reject({ installation: { ...installation, ...changes } });
  await reject({ adapter: { ...adapter, build: 'Release' } });
  for (const patch of [{ port: 80 }, { token: connection.serverToken }, { serverToken: '"' }])
    await reject({ connection: { ...connection, ...patch } });
  file(application, before + '\n// PackageList(this).packages.apply {');
  await reject({});
  file(application, before);
  file(dir + 'RNBoxConnection.kt', 'foreign');
  await reject({});
});

test('Android rejects linked inputs and linked output directories', async t => {
  const { input, application } = await setup(t);
  const path = join(input.project, application);
  linkSync(path, path + '.backup');
  await assert.rejects(nativeChanges(input), /INVALID_ANDROID_INPUT/);
  const other = await setup(t);
  symlinkSync(other.input.project, join(other.input.project, 'android/app/src/debug'));
  await assert.rejects(nativeChanges(other.input), /INVALID_ANDROID_INPUT/);
});

test('Android does not insert into a comment when the actual PackageList contains trivia', async t => {
  const { input, file, application, before } = await setup(t);
  file(application, before.replace('PackageList( this )', 'PackageList /* real */ ( this )') +
    '\n// PackageList(this).packages.apply {');
  await assert.rejects(nativeChanges(input), { message: 'INVALID_ANDROID_INPUT' });
});
