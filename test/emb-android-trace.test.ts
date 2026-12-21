import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { analyzeEmbedded, planEmbedded } from '../src/embedded-setup/index.js';
import { fixture } from './emb-setup-fixture.js';

type Change = { path: string; before: string | null; after: string };
const { nativeChanges }: { nativeChanges(input: unknown): Promise<Change[]> } =
  await import(resolve('experiments/embedded/android/index.mjs'));

async function setup(t: TestContext, extensions: string[]) {
  const f = fixture(t);
  const project = realpathSync(f.root);
  const rule = { origin: 'https://example.org', methods: ['GET'], path: '/tasks/:id', query: [],
    request: { headers: [], pointers: [] }, response: { headers: [], pointers: [] } };
  const { adapter } = planEmbedded(await analyzeEmbedded({ project }), { platform: 'android',
    operations: ['inspect', 'press', 'react', 'network'], networkInspector: { name: 'demo', routes: [rule] } });
  assert.ok(adapter);
  const policy = { ...adapter.policy, networkInspector: { name: 'demo', routes: [{ ...rule, extensions }] } };
  const installation = { version: 5, platform: 'android', projectRoot: project, installationId: randomUUID(), policy };
  const connection = { port: 18475, token: 'a'.repeat(64), serverToken: 'b'.repeat(64) };
  return { ...f, input: { project, adapter: { ...adapter, policy }, installation, connection } };
}

test('Android scopes native registration and JNI to Debug correlation', async t => {
  const { input, read } = await setup(t, ['correlation']);
  const changes = await nativeChanges(input);
  assert.deepEqual(changes, await nativeChanges(input));
  const build = changes.find(c => c.path === 'android/app/build.gradle')!;
  assert.equal(build.before, read(build.path));
  assert.equal(build.after.replace(/\n\/\/ RNBoxTrace begin\n[^]*?\/\/ RNBoxTrace end\n$/, ''), build.before);
  assert.match(build.after, /withBuildType\('debug'\)/);
  assert.doesNotMatch(build.after, /externalNativeBuild|appmodules|NetworkingModule/);
  assert.ok(changes.some(c => c.path === 'android/app/src/debug/rnbox/RNBoxPress.cpp'));
  const bridge = changes.find(c => c.path.endsWith('RNBoxEmbedded.kt'))!.after;
  assert.match(bridge, /isBlockingSynchronousMethod = true/);
  assert.doesNotMatch(bridge, /traceForward|traceOpen|traceConfirm/);
  assert.deepEqual(changes.filter(c => c.after.includes(input.connection.token)).map(c => c.path),
    ['android/app/src/debug/java/org/example/RNBoxConnection.kt']);
});

test('Android transport alone preserves all nine send arguments and omits JNI', async t => {
  const { input } = await setup(t, ['transport']);
  const changes = await nativeChanges(input);
  assert.ok(changes.every(c => !c.path.includes('RNBoxPress')));
  const bridge = changes.find(c => c.path.endsWith('RNBoxEmbedded.kt'))!.after;
  assert.match(bridge, /fun traceForward\(permit: String,/);
  assert.match(bridge, /isBlockingSynchronousMethod = true\)\s+fun traceOpen\(captureId: String,/);
  assert.match(bridge, /@ReactMethod\s+fun traceConfirm\(captureId: String,/);
  assert.match(bridge, /trace.forward\(permit, method, url, id, headers, data, responseType, incremental, timeout, credentials\)/);
  assert.match(changes.find(c => c.path.endsWith('build.gradle'))!.after, /'okhttp', '4.9.2', 'jar'/);
});

test('Android refuses unknown Gradle ownership and conflicting native sources', async t => {
  const { input, read, file } = await setup(t, ['correlation', 'transport']);
  const build = 'android/app/build.gradle';
  const original = read(build);
  file(build, original + '\nexternalNativeBuild {}');
  await assert.rejects(nativeChanges(input), /INVALID_ANDROID_INPUT/);
  file(build, original);
  file('android/app/src/debug/rnbox/RNBoxPress.cpp', 'existing');
  await assert.rejects(nativeChanges(input), /INVALID_ANDROID_INPUT/);
});

test('Android checks version drift only when executing the Debug task', async t => {
  const { input } = await setup(t, ['correlation']);
  const build = (await nativeChanges(input)).find(c => c.path.endsWith('build.gradle'))!.after;
  assert.match(build, /@TaskAction void validateAndBuild\(\) \{\s+if \(!compatible.get\(\)\)/);
  assert.doesNotMatch(build.slice(build.indexOf('onVariants(')), /throw new GradleException/);
});
