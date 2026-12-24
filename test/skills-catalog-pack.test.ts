import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { catalogSchema, ids, owner, packages, type SkillPackage } from '../src/skills/schema.js';
import { temp } from './fixture.js';

const source = resolve(import.meta.dirname, '../..');
const location = (base: string, name: SkillPackage) => name === 'rnbox' ? base : join(base, 'packages', name.slice(7));
type Archive = { name: SkillPackage; filename: string; files: { path: string }[] };
const paths = (pkg: Archive) => pkg.files.map(f => f.path).sort();
const canary = 'RNBOX_PRIVATE_FILE_CANARY';

function pack(cwd: string, destination?: string): Archive[] {
  const args = ['pack', '--offline', '--json', '--ignore-scripts', '--workspaces', '--include-workspace-root'];
  args.push(...(destination ? ['--pack-destination', destination] : ['--dry-run']));
  const result: Archive[] = JSON.parse(execFileSync('npm', args, { cwd, encoding: 'utf8' }));
  assert.deepEqual(result.map(p => p.name).sort(), [...packages].sort());
  for (const pkg of result) {
    const list = paths(pkg);
    assert(list.includes('skills/catalog.json'));
    assert.deepEqual(list.filter(path => /node_modules|\.xcode\.env\.local|\.keystore|private|\.npmrc|\.pem$|\.env$|^dist\/test\//i
      .test(path) && path !== 'host/ios/.xcode.env'), [], pkg.name);
    if (pkg.name === 'rnbox') {
      for (const name of [
        'app-cli/network', 'app-cli/network-output',
        ...['changes', 'command', 'doctor', 'index', 'meta-command', 'meta', 'storage'].map(name => 'embedded-setup/' + name),
      ]) {
        for (const ext of ['.js', '.d.ts']) {
          const file = 'dist/src/' + name + ext;
          assert(list.includes(file), file);
        }
      }
      const network = ['correlation', 'history', 'observer', 'session', 'session-trace', 'trace-wire', 'transforms'];
      assert.deepEqual(list.filter(path => path.startsWith('src/devtools/network-')),
        network.map(part => 'src/devtools/network-' + part + '.cjs').sort());
      assert.deepEqual(list.filter(path => path.startsWith('dist/src/embedded-cli/')),
        ['dist/src/embedded-cli/metro-host.d.ts', 'dist/src/embedded-cli/metro-host.js']);
      assert(list.includes('src/devtools/events.cjs'));
      assert.deepEqual(list.filter(path => path.startsWith('experiments/embedded/')), []);
      assert.deepEqual(list.filter(path => path.startsWith('src/embedded-setup/')), ['src/embedded-setup/SKILL.md']);
      assert(!list.some(path => /^src\/devtools\/(expo-)?embedded\.cjs$/.test(path)));
      assert.equal(list.filter(path => path.startsWith('dist/src/embedded-setup/')).length, 14);
      for (const path of [
        'bin/rnbox', 'dist/src/cli.js', 'metro.cjs', 'src/devtools/embedded-bootstrap.cjs',
        'host/ios/.xcode.env', 'host/ios/Podfile.lock', 'host/ios/Injected/prepare.rb', 'host/android/gradlew',
        'host/android/gradle/wrapper/gradle-wrapper.jar', 'host/android/injected/Injected.kt',
        'host/android/app/src/main/jni/CMakeLists.txt', 'host/android/app/src/test/resources/android.jsonl',
      ]) assert(list.includes(path), path);
    } else {
      assert(list.includes('dist/index.js') && list.includes('dist/index.d.ts'));
      if (pkg.name === '@rnbox/client') {
        assert(list.includes('skills/network.md'));
        const modules = ['app', 'devtools', 'embedded', 'index', 'projection', 'session', 'session-channel',
          'session-probe', 'network-local', 'network-local-client', 'network-mask', 'network-trace'];
        assert.deepEqual(list.filter(path => path.startsWith('dist/')),
          modules.flatMap(name => ['dist/' + name + '.js', 'dist/' + name + '.d.ts']).sort());
      }
    }
  }
  return result;
}

function verifyArchive(dir: string, pkg: Archive) {
  const path = join(dir, pkg.filename);
  const manifest = JSON.parse(execFileSync('tar', ['-xOzf', path, 'package/package.json'], { encoding: 'utf8' }));
  assert.equal(manifest.name, pkg.name);
  assert(!manifest.private);
  assert.equal(manifest.publishConfig.access, 'public');
  assert.notEqual(manifest.version, '0.0.0');
  for (const file of ['LICENSE', 'README.md']) assert(paths(pkg).includes(file), pkg.name + ' missing ' + file);
  const list = execFileSync('tar', ['-tzf', path], { encoding: 'utf8' }).trim().split('\n').sort();
  assert.deepEqual(list, paths(pkg).map(p => 'package/' + p));
  assert(!execFileSync('tar', ['-xOzf', path], { maxBuffer: 16 * 1024 * 1024 }).includes(canary));
  return path;
}

function put(file: string, data: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
}

test('release tarballs exclude unrelated files and work together outside the workspace', async t => {
  const stage = temp(t);
  const out = temp(t);
  // Preview the real workspace first. Only copy the selected files to the disposable staging area.
  for (const pkg of pack(source)) {
    for (const file of paths(pkg)) {
      const target = join(location(stage, pkg.name), file);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(location(source, pkg.name), file), target);
    }
  }
  for (const id of ids) {
    const file = join(location(stage, owner[id]), 'skills', id + '.md');
    assert(existsSync(file), 'missing packaged skill ' + id);
  }
  const clean = pack(stage);
  const lists = (entries: Archive[]) => Object.fromEntries(entries.map(p => [p.name, paths(p)]));
  await t.test('a dirty staging area has the same package contents', child => {
    const dirty = temp(child);
    cpSync(stage, dirty, { recursive: true });
    for (const file of [
      'dist/src/embedded-setup/plan.js', 'dist/src/embedded-setup/lifecycle.d.ts', 'src/embedded-setup/expo-plugin.cjs',
      'experiments/embedded/probe.js', 'src/devtools/embedded.cjs', 'src/devtools/expo-embedded.cjs',
      'dist/src/app/installation.js', 'dist/src/embedded-cli/listener.d.ts', 'src/devtools/network-policy.cjs',
      'packages/client/dist/session-policy.js', 'packages/client/dist/network.d.ts', 'ios/RNBoxConsent.inc',
      'android/src/debug/java/dev/rnbox/embedded/Pairing.kt', 'experiments/embedded/devtools.js',
      'ios/Unrelated.inc', 'ios/.swiftpm/workspace-state.json', 'android/src/debug/java/dev/rnbox/embedded/Extra.kt',
      'android/build/generated/Generated.java', 'android/tests/Helper.kt', 'src/devtools/embedded-extra.cjs',
      'host/node_modules/canary/index.js', 'host/ios/.xcode.env.local', 'host/ios/Pods/test.m',
      'host/android/app/build/generated/key.kt', 'host/ios/Private.m', 'dist/src/private.js',
      'src/devtools/private.cjs', 'src/devtools/network-private.cjs', 'packages/client/dist/network-private.js',
      'dist/src/app-cli/network-private.js', 'dist/src/embedded-setup/network-private.js',
      'dist/src/embedded-setup/expo-private.js', 'src/embedded-setup/expo-private.cjs', 'src/devtools/expo-private.cjs',
      'skills/private.md', 'dist/test/key.js', 'key.pem',
      'packages/test/dist/private.js', 'packages/client/skills/private.md', 'packages/performance/.npmrc.backup',
    ]) put(join(dirty, file), canary);
    assert.deepEqual(lists(pack(dirty)), lists(clean));
    const dir = temp(child);
    const result = pack(dirty, dir);
    assert.deepEqual(lists(result), lists(clean));
    for (const pkg of result) verifyArchive(dir, pkg);
  });
  const archives = pack(stage, out);
  assert.deepEqual(lists(archives), lists(clean));
  const tarballs = new Map<SkillPackage, string>();
  for (const pkg of archives) {
    tarballs.set(pkg.name, verifyArchive(out, pkg));
    t.diagnostic(pkg.name + ' — ' + pkg.files.length + ' files');
  }
  const project = temp(t);
  const modules = join(project, 'node_modules');
  const env: NodeJS.ProcessEnv = { ...process.env, RNBOX_HOME: temp(t), RNBOX_NO_UPDATE_CHECK: '1' };
  delete env.RNBOX_CONTEXT;
  delete env.RNBOX_UPDATE_SOURCE;
  delete env.NODE_PATH;
  put(join(project, 'package.json'), '{"private":true,"type":"module"}');
  function install(...paths: string[]) {
    execFileSync('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', ...paths],
      { cwd: project, env, stdio: 'pipe' });
  }
  install(...tarballs.values());
  for (const name of packages) assert.equal(realpathSync(join(modules, name)), join(modules, name));
  const app = temp(t);
  const cwd = join(app, 'subdir');
  put(join(app, 'package.json'), '{}');
  put(join(app, 'index.js'), '// application');
  put(join(app, '.agents/skills/rnbox/SKILL.md'), '# Project skill');
  const hashes = () => ['index.js', '.agents/skills/rnbox/SKILL.md'].map(file =>
    createHash('sha256').update(readFileSync(join(app, file))).digest('hex'));
  const before = hashes();
  put(join(cwd, 'node_modules/@rnbox/test/skills/e2e.md'), canary);
  const bin = join(modules, '.bin/rnbox');
  function run(args: string[], code = 0) {
    const r = spawnSync(bin, ['skills', ...args], { cwd, env, encoding: 'utf8' });
    assert.equal(r.status, code, r.stderr || r.stdout);
    assert.equal(r.stderr, '');
    assert(!r.stdout.includes(canary));
    return r.stdout;
  }
  const catalog = () => catalogSchema.parse(JSON.parse(run(['--json'])).result);
  const first = catalog();
  assert(first.topics.every(t => t.state === 'available'));
  assert.match(run(['--help']), /rnbox skills/);
  for (const id of ids) {
    const md = readFileSync(join(location(stage, owner[id]), 'skills', id + '.md'), 'utf8');
    assert.equal(run([id]), md);
    assert.equal(JSON.parse(run([id, '--json'])).result.markdown, md);
  }
  assert.equal(JSON.parse(run(['../' + canary, '--json'], 2)).error.code, 'UNKNOWN_TOPIC');

  const unbound = spawnSync(bin, ['network', 'list', '--limit', '1', '--json'], { cwd, env, encoding: 'utf8' });
  assert.equal(unbound.status, 1, unbound.stderr || unbound.stdout);
  assert.equal(unbound.stderr, '');
  assert.equal(JSON.parse(unbound.stdout).code, 'NO_TARGET');

  const check = join(project, 'check.ts');
  put(check, `
    import { Client, connect, type AppClient, type NetworkInspector } from 'rnbox';
    import type { Correlation, NetworkExtension, Transport } from 'rnbox';
    import { AppError, type AppIdentity } from '@rnbox/client';
    import type { Binding, HostMessage } from '@rnbox/client/session';
    import { createTest } from '@rnbox/test';
    import { measure } from '@rnbox/performance';
    const identity: AppIdentity = { targetId: 'app', runtime: 'runtime', connectionId: 'connection' };
    const binding: Binding = { ...identity, projectId: 'project' };
    const connected: HostMessage = { type: 'connected', binding, version: 7 };
    // @ts-expect-error A command cannot omit the live binding.
    const cancel: HostMessage = { type: 'cancel', id: 'command', version: 7 };
    // @ts-expect-error The old revision is not part of a v7 identity.
    const revised: AppIdentity = { ...identity, policyRevision: 2 };
    const open: () => Promise<AppClient> = connect;
    const inspector = async (): Promise<NetworkInspector> => (await connect()).networkInspector;
    async function evidence(net: NetworkInspector, ref: string, actionId: string) {
      const include: NetworkExtension[] = ['correlation', 'transport'];
      const page = await net.list({ actionId });
      const { sections } = await net.get(ref, { include });
      const correlation: Correlation | undefined = sections.correlation;
      const transport: Transport | undefined = sections.transport;
      return { page, correlation, transport };
    }
    if (![Client, open, inspector, evidence, AppError, createTest, measure].every(x => typeof x === 'function')) throw Error();
  `);
  execFileSync(process.execPath, [check], { cwd: project, env });
  execFileSync(join(source, 'node_modules/.bin/tsc'), [
    '--noEmit', '--strict', '--module', 'nodenext', '--target', 'es2024', '--types', 'node',
    '--typeRoots', join(source, 'node_modules/@types'), check,
  ], { cwd: project, env });

  const sdk = location(stage, '@rnbox/test');
  const manifest = join(sdk, 'package.json');
  put(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), version: '1.2.3' }));
  put(join(sdk, 'skills/e2e.md'), '# Updated E2E\n');
  const command = ['pack', '--json', '--offline', '--ignore-scripts', '--workspaces=false'];
  const [next]: Archive[] = JSON.parse(execFileSync('npm', [...command, '--dry-run'], { cwd: sdk, encoding: 'utf8' }));
  assert.deepEqual(paths(next!), lists(clean)['@rnbox/test']);
  execFileSync('npm', [...command, '--pack-destination', out], { cwd: sdk });
  install(verifyArchive(out, next!));
  const second = catalog();
  assert.deepEqual(second.topics.filter(t => t.id !== 'e2e'), first.topics.filter(t => t.id !== 'e2e'));
  assert.deepEqual(hashes(), before);
  assert.equal(second.topics.find(t => t.id === 'e2e')?.version, '1.2.3');
  assert.equal(run(['e2e']), '# Updated E2E\n');
  install(tarballs.get('@rnbox/test')!);
  assert.deepEqual(catalog(), first);
  assert.deepEqual(hashes(), before);

  put(join(modules, '@rnbox/client/dist/index.js'), 'throw Error("do not import")');
  assert(catalog().topics.every(t => t.state === 'available'));
  const minimal = temp(t);
  put(join(minimal, 'package.json'), '{"private":true}');
  execFileSync('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
    tarballs.get('rnbox')!, tarballs.get('@rnbox/client')!], { cwd: minimal, env });
  const small = execFileSync(join(minimal, 'node_modules/.bin/rnbox'), ['skills', '--json'], { cwd, env, encoding: 'utf8' });
  assert.deepEqual(catalogSchema.parse(JSON.parse(small).result).topics.filter(t => t.state === 'unavailable')
    .map(t => t.id), ['e2e', 'performance']);
  rmSync(join(modules, '@rnbox/client/dist/index.js'));
  assert.equal(JSON.parse(run(['debug', '--json'], 1)).error.code, 'PACKAGE_INVALID');
  for (const name of ['test', 'performance']) rmSync(join(modules, '@rnbox', name), { recursive: true });
  assert.equal(JSON.parse(run(['e2e', '--json'], 1)).error.code, 'PACKAGE_MISSING');
  rmSync(join(modules, '@rnbox/client'), { recursive: true });
  const version = JSON.parse(readFileSync(join(modules, 'rnbox/package.json'), 'utf8')).version;
  for (const flag of ['--version', '-v']) {
    const result = spawnSync(bin, [flag], { cwd, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, version + '\n');
  }
  assert.equal(JSON.parse(run(['debug', '--json'], 1)).error.code, 'PACKAGE_MISSING');
  assert.equal(catalog().topics.filter(t => t.state === 'available').length, 3);
  assert.equal(JSON.parse(run(['meta', 'plan', '--json'], 1)).error.code, 'PACKAGE_INVALID');
});
