import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, realpathSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { analyzeEmbedded, planEmbedded } from '../src/embedded-setup/index.js';
import { fixture, openStepProject } from './emb-setup-fixture.js';

type Change = { path: string; before: string | null; after: string };
const { nativeChanges }: { nativeChanges: (input: unknown) => Promise<Change[]> } =
  await import(resolve('experiments/embedded/ios/index.mjs'));

async function input(t: TestContext) {
  const f = fixture(t);
  const project = realpathSync(f.root);
  if (process.platform === 'darwin') {
    openStepProject(f);
  }
  const plan = planEmbedded(await analyzeEmbedded({ project }), {
    platform: 'ios', operations: ['inspect', 'owners', 'fill'], testData: true,
  });
  const adapter = plan.adapter!;
  assert.ok(adapter && adapter.native.platform === 'ios');
  const installation = { version: 5, installationId: randomUUID(), projectRoot: project,
    platform: 'ios', policy: adapter.policy };
  const connection = { port: 18474, token: randomBytes(32).toString('hex'), serverToken: randomBytes(32).toString('hex') };
  return { f, args: { project, adapter, installation, connection }, scene: adapter.native.scene };
}

test('iOS plans only native Debug changes and keeps private values in a new header',
  { skip: process.platform !== 'darwin' }, async t => {
    const { f, args, scene } = await input(t);
    const changes = await nativeChanges(args);
    assert.deepEqual(changes.map(c => c.path), [scene, f.project, 'ios/RNBoxEmbedded/RNBoxEmbedded.h',
      'ios/RNBoxEmbedded/RNBoxEmbedded.mm', 'ios/RNBoxEmbedded/RNBoxConnection.h']);
    for (const { path, before, after } of changes) {
      if (before === null) assert.equal(existsSync(join(args.project, path)), false);
      else assert.equal(f.read(path), before);
      for (const key of [args.connection.token, args.connection.serverToken])
        assert.equal(after.includes(key), path.endsWith('/RNBoxConnection.h'));
    }
    assert.match(changes[0]!.after, /#if DEBUG\s+RNBoxEmbeddedAttach\([^)]*\)\s+#endif\s+reactNativeFactory\?\.startReactNative/);
    assert.match(changes[0]!.after, /sceneDidDisconnect[\s\S]+RNBoxEmbeddedDetach/);
    assert.match(changes[1]!.after, /EXCLUDED_SOURCE_FILE_NAMES = "\$\(inherited\) RNBoxEmbedded.mm"/);
    assert.match(changes[1]!.after, /SWIFT_OBJC_BRIDGING_HEADER = "RNBoxEmbedded\/RNBoxEmbedded.h"/);
    const module = changes[3]!.after;
    assert.deepEqual(module.match(/^#(?:if|endif).*$/gm), ['#if DEBUG', '#endif']);
    assert.doesNotMatch(module, /RNBOX_(TRACE|PRESS|TRANSPORT)|traceOpen|traceConfirm|traceCommand/);
    assert.match(changes[4]!.after, /@"testData": @YES/);
    for (const c of changes) f.file(c.path, c.after);
    await assert.rejects(nativeChanges(args), { message: 'UNSUPPORTED_IOS_INPUT' });
    for (const c of changes) if (c.before !== null) f.file(c.path, c.before);
    assert.equal(f.read(scene), changes[0]!.before);
  });

test('iOS rejects mismatched target, installation, policy and secret formats', async t => {
  const { args } = await input(t);
  const { adapter, installation, connection } = args;
  for (const change of [
    { project: args.project + '/..' },
    { adapter: { ...adapter, build: 'Release' } },
    { adapter: { ...adapter, native: { ...adapter.native, targetId: 'other' } } },
    { adapter: { ...adapter, native: { ...adapter.native, scene: '../SceneDelegate.swift' } } },
    { installation: { ...installation, platform: 'android' } },
    { installation: { ...installation, installationId: 'bad' } },
    { installation: { ...installation, policy: { ...installation.policy, testData: false } } },
    { connection: { ...connection, port: 0 } },
    { connection: { ...connection, serverToken: connection.token } },
    { connection: { ...connection, token: connection.token + '"' } },
  ]) await assert.rejects(nativeChanges({ ...args, ...change }), { message: 'UNSUPPORTED_IOS_INPUT' });
});

test('iOS refuses linked destinations and changed entry points', async t => {
  const { f, args, scene } = await input(t);
  const original = f.read(scene);
  f.file(scene, original + '\nfunc sceneDidDisconnect(_ scene: UIScene) {}');
  await assert.rejects(nativeChanges(args), { message: 'UNSUPPORTED_IOS_INPUT' });
  f.file(scene, original);
  symlinkSync(args.project, join(args.project, 'ios/RNBoxEmbedded'));
  await assert.rejects(nativeChanges(args), { message: 'UNSUPPORTED_IOS_INPUT' });
  assert.equal(f.read(scene), original);
});
