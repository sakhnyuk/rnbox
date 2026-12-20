import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, linkSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hash, skill, traceSites } from '../src/embedded-setup/changes.js';
import { relayPolicy } from './emb-contract-network-fixture.js';
import { fixture, openStepProject } from './emb-setup-fixture.js';
import { temp } from './fixture.js';

const bin = fileURLToPath(new URL('../../bin/rnbox', import.meta.url));
const params = ['--platform', 'android', '--operations', 'fill,owners,errors,network', '--port', '18764'];
const credentials = 'android/app/src/debug/java/org/example/RNBoxConnection.kt';
function tree(root: string) {
  return readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map(path => {
    const file = join(root, path);
    const info = statSync(file);
    return [path, info.mode, info.isFile() && hash(readFileSync(file, 'utf8'))];
  });
}

function setup(t: TestContext, trace = false) {
  const app = fixture(t);
  const root = realpathSync(app.root);
  const home = temp(t);
  chmodSync(home, 0o700);
  // These fixtures have no RN distribution. Model only the source pin check in
  // the child and exercise the real setup, generators, listener and filesystem.
  let preload = '';
  if (trace) {
    for (const site of traceSites(root, 'android')) app.file('node_modules/' + site.path, 'fixture');
    const transform = fileURLToPath(new URL('../../src/devtools/network-transforms.cjs', import.meta.url));
    preload = `import {createRequire} from 'node:module';
      const req = createRequire(${JSON.stringify(transform)});
      req('./network-transforms.cjs');
      req.cache[req.resolve('./network-transforms.cjs')].exports = ({src}) => src === 'fixture' ? 'ok' : src;`;
  }
  const output: string[] = [];
  function run(args: string[], expected = 0, fault = '', context?: string) {
    const inject = preload || fault ? ['--import', 'data:text/javascript,' + encodeURIComponent(preload + fault)] : [];
    const env: NodeJS.ProcessEnv = { ...process.env, RNBOX_HOME: home };
    if (context) env.RNBOX_CONTEXT = context;
    else delete env.RNBOX_CONTEXT;
    const result = spawnSync(process.execPath, [...inject, bin, 'embedded', ...args, '--json'],
      { cwd: join(root, 'android'), env, timeout: 15000, encoding: 'utf8' });
    output.push(result.stdout, result.stderr);
    assert.equal(result.stderr.length, 0);
    assert.equal(result.status, expected, args[0] + ' status ' + result.status + ' code ' +
      (result.stdout ? JSON.parse(result.stdout).code : 'empty'));
    if (expected === 23) return;
    assert.equal(result.stdout.trim().split('\n').length, 1);
    return JSON.parse(result.stdout);
  }
  const plan = () => ['apply', ...params, '--plan', run(['plan', ...params]).digest];
  const remove = (id: string) => ['remove', '--target', id];
  return { ...app, root, home, run, plan, remove, output };
}

test('real CLI applies twice, retains unrelated edits, rejects changes inside its blocks and rotates credentials', t => {
  const { run, plan, remove, root, home, file, read, application, output } = setup(t);
  const original = read(application);
  const args = plan();
  const { targetId } = run(args);
  const first = tree(root);
  const timestamp = statSync(join(root, credentials)).mtimeMs;
  const again = run(args);
  assert.equal(again.targetId, targetId);
  assert.equal(again.changed, false);
  assert.deepEqual(tree(root), first);
  assert.equal(statSync(join(root, credentials)).mtimeMs, timestamp);
  assert.equal(run(['doctor']).active[0].targetId, targetId);
  assert.equal(run(['plan', ...params], 1).code, 'ALREADY_INSTALLED');
  assert.equal(run(remove(randomUUID()), 1).code, 'STALE_TARGET');
  assert.equal(run(['verify', '--target', targetId], 1).code, 'NO_LISTENER');
  const connection = join(home, 'embedded/installations', targetId, 'connection.json');
  const pair = JSON.parse(readFileSync(connection, 'utf8'));
  for (const key of [pair.token, pair.serverToken]) {
    assert(read(credentials).includes(key));
    for (const [path] of first) {
      const absolute = join(root, String(path));
      if (path !== credentials && statSync(absolute).isFile()) assert(!read(String(path)).includes(key));
    }
    for (const path of readdirSync(home, { recursive: true, encoding: 'utf8' })) {
      const absolute = join(home, path);
      if (absolute !== connection && statSync(absolute).isFile()) assert(!readFileSync(absolute, 'utf8').includes(key));
    }
    assert(!output.join('').includes(key));
  }
  for (const path of [connection, join(root, credentials)]) assert.equal(statSync(path).mode & 0o777, 0o600);
  const published = read(application);
  file(application, published.replace('Class.forName', 'alternative'));
  const drift = tree(root);
  assert.equal(run(remove(targetId), 1).file, application);
  assert.deepEqual(tree(root), drift);
  file(application, '// local\n' + published);
  file('.gitignore', read('.gitignore') + '/scratch\n');
  assert(run(remove(targetId)).removed);
  assert(!run(remove(targetId)).removed);
  assert.equal(read('.gitignore'), '/scratch\n');
  assert.equal(read(application), '// local\n' + original);
  assert(!existsSync(connection) && !existsSync(join(root, skill)));
  const next = run(plan());
  assert.notEqual(next.targetId, targetId);
  assert(!read(credentials).includes(pair.token) && !read(credentials).includes(pair.serverToken));
  run(remove(targetId), 1);
  run(remove(next.targetId));
});

test('changed preimages, unsafe files and unknown setups fail before project writes', t => {
  const { root, run, plan, file, read, application } = setup(t);
  const args = plan();
  file(application, read(application) + '\n// user');
  const changed = tree(root);
  assert.equal(run(args, 1).code, 'PLAN_CHANGED');
  assert.deepEqual(tree(root), changed);
  const path = join(root, '.rnbox');
  symlinkSync(join(root, 'android'), path);
  run(args, 1);
  unlinkSync(path);
  linkSync(join(root, application), join(root, 'alias'));
  run(args, 1);
  unlinkSync(join(root, 'alias'));
  file('metro.config.js', 'throw Error("not executed")');
  const unsupported = tree(root);
  assert.equal(run(args, 1).code, 'BLOCKED');
  assert.deepEqual(tree(root), unsupported);
});

test('Git protects credentials from normal staging and refuses tracked deletions', t => {
  const { root, run, plan, remove, file } = setup(t);
  function git(...args: string[]) {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  }
  git('init', '--quiet');
  file('.gitignore', 'node_modules/\n');
  const { targetId } = run(plan());
  assert(git('check-ignore', '-v', credentials).includes('RNBoxConnection.kt'));
  assert(git('status', '--short', '--ignored', '--untracked-files=all').includes('!! ' + credentials));
  git('add', '-A');
  assert(!git('ls-files').includes(credentials));
  run(remove(targetId));
  file(credentials, 'tracked');
  git('add', '-f', credentials);
  unlinkSync(join(root, credentials));
  const before = tree(root);
  assert.equal(run(plan(), 1).file, credentials);
  assert.deepEqual(tree(root), before);
});

// Instrument only the child process. No fault switch in the shipping installer.
function fault(when: string, effect = 'process.exit(23)', before = false) {
  return `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    const rename = fs.renameSync; let fired = false;
    fs.renameSync = (from, to) => {
      if (!${before}) rename(from, to);
      if (!fired && (${when})) { fired = true; ${effect} }
      if (${before}) rename(from, to);
    };
    syncBuiltinESMExports();`;
}
test('rollback on a thrown error and recovery after interrupted writes, publication and de-registration', t => {
  const { root, run, plan, remove } = setup(t);
  const before = tree(root);
  const args = plan();
  const atEntry = "to.endsWith('/index.js')";
  run(args, 1, fault(atEntry, 'throw Error("injected")'));
  assert.deepEqual(tree(root), before);
  run(args, 23, fault(atEntry));
  run(args, 23, fault("to.includes('/installations/')"));
  const { targetId, changed } = run(args);
  assert.equal(changed, false);
  run(remove(targetId), 23, fault("from.includes('/installations/')"));
  assert(run(remove(targetId)).removed);
  assert.deepEqual(tree(root), before);
});

test('interruption at publication of a new directory leaves no residue after explicit recovery', t => {
  const { run, root, plan, home, remove } = setup(t);
  const before = tree(root);
  const args = plan();
  run(args, 23, `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    for (const [op, at] of [['mkdirSync', 0], ['renameSync', 1]]) {
      const original = fs[op];
      fs[op] = (...args) => {
        const result = original(...args);
        if (String(args[at]).endsWith('/.rnbox')) process.exit(23);
        return result;
      };
    }
    syncBuiltinESMExports();`);
  const dir = join(home, 'embedded/setup');
  const journal = readdirSync(dir).find(name => name.endsWith('.json'))!;
  const state = JSON.parse(readFileSync(join(dir, journal), 'utf8'));
  assert(run(remove(state.installation.installationId)).removed);
  assert.deepEqual(tree(root), before);
});

test('different private homes serialize writes to the same project', async t => {
  const { run, plan, root, home, remove } = setup(t);
  const other = temp(t);
  chmodSync(other, 0o700);
  const args = plan();
  const before = tree(root);
  // Stop the first process after taking the project lock, before the first insertion.
  const pause = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    const original = fs.mkdirSync;
    fs.mkdirSync = function(path, ...args) {
      if (String(path).includes('/embedded/setup/') && !String(path).endsWith('.lock')) {
        fs.writeSync(1, 'locked\\n');
        fs.readSync(0, Buffer.alloc(1), 0, 1, null);
        fs.mkdirSync = original;
        syncBuiltinESMExports();
      }
      return original(path, ...args);
    };
    syncBuiltinESMExports();`;
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const processArgs = ['--import', 'data:text/javascript,' + encodeURIComponent(pause), bin, 'embedded', ...args, '--json'];
  const proc = spawn(process.execPath, processArgs, { cwd: root, env: { ...process.env, RNBOX_HOME: home }, timeout: 15000 });
  const closed = once(proc, 'close');
  const [data] = await once(proc.stdout, 'data');
  let rival;
  try {
    assert.equal(data.toString(), 'locked\n');
    rival = spawnSync(process.execPath, [bin, 'embedded', ...args, '--json'], {
      cwd: root, env: { ...process.env, RNBOX_HOME: other }, timeout: 5000, encoding: 'utf8',
    });
  } finally { proc.stdin.end('1'); }
  const [code] = await closed;
  assert.equal(JSON.parse(rival.stdout).code, 'BUSY');
  assert.equal(code, 0);
  const first = run(args);
  assert(!first.changed);
  run(remove(first.targetId));
  assert.deepEqual(tree(root), before);
});

for (const version of [2, 3, 4]) test('v' + version + ' listener rejects revoked keys, verifies live access and closes during remove', async t => {
  const { createServer } = await import('node:net');
  const { once } = await import('node:events');
  const { WebSocket } = await import('ws');
  const { run, remove, home, root, file, output } = setup(t, version === 4);
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const addr = probe.address();
  assert(addr && typeof addr === 'object');
  const { port } = addr;
  await new Promise<void>(done => probe.close(() => done()));
  const flags = ['--platform', 'android', '--port', String(port), '--operations', 'network,errors'];
  const profile = relayPolicy('android');
  if (version === 4) Object.assign(profile.routes[0]!, { extensions: ['transport'] });
  if (version >= 3) {
    file('rules.json', JSON.stringify(profile));
    flags.push('--network-policy', '../rules.json');
  }
  const args = ['apply', ...flags, '--plan', run(['plan', ...flags]).digest];
  const credentialsFor = (id: string) => JSON.parse(readFileSync(
    join(home, version === 4 ? 'embedded/installations-v4' : 'embedded/installations', id, 'connection.json'), 'utf8'));
  const old = run(args);
  const previous = credentialsFor(old.targetId);
  run(remove(old.targetId));
  const { targetId, policy } = run(args);
  const current = credentialsFor(targetId);
  assert(current.serverToken !== previous.serverToken);
  const open = (token: string) => new WebSocket('ws://127.0.0.1:' + port + '/embedded', {
    headers: { origin: 'rnbox://embedded', authorization: 'Bearer ' + token }, handshakeTimeout: 3000,
  });
  run(['start', '--target', targetId]);
  try {
    await assert.rejects(once(open(previous.token), 'open'), /Unexpected server response: 401/);
    const connect = async (inspector: boolean, ready = true) => {
      const live = open(current.token);
      const [message] = await once(live, 'message');
      assert(JSON.parse(message.toString()).serverToken === current.serverToken);
      assert.equal(JSON.parse(message.toString()).version, version);
      const hello = { version, installationId: targetId, platform: 'android', runtime: randomUUID(),
        policy: version >= 3 ? { ...policy, networkInspector: profile } : policy, capabilities: policy.capabilities, unavailable: [],
        ...(inspector && { networkInspector: { policy: profile.name, fields: ['request', 'response', 'headers', 'initiator', 'timing'],
          ...(version === 4 && { extensions: { transport: ready
            ? { ready, sources: ['okhttp'], measures: ['bodyRead'] } : { ready, reason: 'unsupported' } } }) } }) };
      await new Promise<void>((resolve, reject) =>
        live.send(JSON.stringify(hello), error => error ? reject(error) : resolve()));
      return live;
    };
    const verify = ['verify', '--target', targetId];
    if (version >= 3) {
      const metadata = await connect(false);
      const result = run(verify, 1);
      assert(!result.ready && result.status.capabilities.network);
      assert.deepEqual(result.unavailable, version === 4 ? ['networkInspector', 'networkInspector.transport'] : ['networkInspector']);
      metadata.close();
      await once(metadata, 'close');
    }
    if (version === 4) {
      const inactive = await connect(true, false);
      assert.deepEqual(run(verify, 1).unavailable, ['networkInspector.transport']);
      inactive.close();
      await once(inactive, 'close');
    }
    const live = await connect(version >= 3);
    const checked = run(verify);
    const bindings: string[] = [];
    if (version >= 3) {
      assert.equal(checked.status.networkInspector.policy, profile.name);
      const unavailable = run(verify, 1, '', randomUUID());
      assert.equal(unavailable.ready, false);
      assert(!unavailable.status.networkInspector);
      const api = new URL('../src/app/index.js', import.meta.url).href;
      for (const inspector of [true, false]) {
        const id = execFileSync(process.execPath, ['--input-type=module', '-e',
          "import {bind} from '" + api + "';console.log(await bind({ targetId: '" + targetId + "', networkInspector: " + inspector + " }))"],
          { cwd: root, env: { ...process.env, RNBOX_HOME: home }, encoding: 'utf8' }).trim();
        const path = join(home, 'contexts', hash(JSON.stringify(root)), id + '.json');
        bindings.push(path);
        const result = run(verify, inspector ? 0 : 1, '', id);
        assert.equal(result.ready, inspector);
        assert.equal(!!result.status.networkInspector, inspector);
        if (inspector) {
          const data = JSON.parse(readFileSync(path, 'utf8'));
          writeFileSync(path, JSON.stringify({ ...data, networkProfile: '0'.repeat(64) }));
          const mismatch = run(verify, 1, '', id);
          assert(!mismatch.ready && !mismatch.status.networkInspector);
        }
      }
      assert.doesNotMatch(output.join(''), /tasks\/101|10\.0\.2\.2|important|content-type/);
    }
    assert(checked.ready && checked.status.capabilities.network && !checked.status.capabilities.inspect);
    const closed = once(live, 'close');
    assert(run(remove(targetId)).removed);
    await closed;
    for (const path of bindings) assert(!existsSync(path));
  } finally {
    run(remove(targetId));
  }
});

for (const platform of ['android', 'ios'] as const) {
  test(platform + ' explicit v2/v3 changes, exact digest, local input and safe recovery',
    { skip: platform === 'ios' && process.platform !== 'darwin' }, t => {
      const f = setup(t);
      const { run, root, read, file, home, output, remove } = f;
      if (platform === 'ios') {
        openStepProject(f);
        file('ios/Pods/Manifest.lock', read('ios/Podfile.lock'));
      }
      const flags = ['--platform', platform, '--operations', 'network', '--port', '18476'];
      const rule = relayPolicy(platform);
      const path = join(home, 'PRIVATE_FILENAME');
      const write = (text: string) => writeFileSync(path, text);
      const original = JSON.stringify(rule);
      write(original);
      const details = [...flags, '--network-policy', path];
      const before = tree(root);
      const preview = run(['plan', ...details]);
      const args = ['apply', ...details, '--plan', preview.digest];
      const legacy = ['apply', ...flags, '--plan', run(['plan', ...flags]).digest];
      assert.deepEqual(tree(root), before);
      assert.notEqual(legacy.at(-1), preview.digest);
      const worker = '.rnbox/embedded/worker.cjs';
      const first = run(legacy);
      assert(!first.networkInspector);
      assert(!read(worker).includes('network-'));
      assert.equal(run(args, 1).code, 'ALREADY_INSTALLED');
      run(remove(first.targetId));
      for (const changed of [original + '\n', original.replace('/important', '/other')]) {
        write(changed);
        assert.equal(run(args, 1).code, 'PLAN_CHANGED');
        assert.deepEqual(tree(root), before);
      }
      write(original.replace('/important', '/token'));
      assert.equal(run(args, 1).code, 'INVALID_NETWORK_POLICY');
      write(original);
      run(args, 23, fault("to.endsWith('/index.js')"));
      const current = run(args);
      const installed = tree(root);
      assert.deepEqual(current.networkInspector, preview.networkInspector);
      assert.deepEqual(run(['doctor']).active[0].networkInspector, preview.networkInspector);
      assert.deepEqual(run(args), { ...current, changed: false });
      assert.equal(run(legacy, 1).code, 'ALREADY_INSTALLED');
      write(original.replace('/important', '/other'));
      assert.equal(run(args, 1).code, 'ALREADY_INSTALLED');
      assert.deepEqual(tree(root), installed);
      unlinkSync(path);
      const connection = join(home, 'embedded/installations', current.targetId, 'connection.json');
      const { token, serverToken } = JSON.parse(readFileSync(connection, 'utf8'));
      assert(!output.join('').includes(token) && !output.join('').includes(serverToken));
      assert.doesNotMatch(output.join(''), /PRIVATE_FILENAME|tasks\/101|important|content-type|relay|10\.0\.2\.2|127\.0\.0\.1/);
      const scope = read(worker);
      assert(scope.includes(original));
      assert.equal(statSync(join(root, worker)).mode & 0o777, 0o600);
      file(worker, scope + '// edit');
      assert.equal(run(remove(current.targetId), 1).file, worker);
      assert.equal(read(worker), scope + '// edit');
      file(worker, scope);
      run(remove(current.targetId), 23, fault("from.includes('/installations/')"));
      assert(run(remove(current.targetId)).removed);
      assert.deepEqual(tree(root), before);
      const next = run(legacy);
      assert(!next.networkInspector);
      assert(!existsSync(connection));
      assert(run(remove(next.targetId)).removed);
      assert.deepEqual(tree(root), before);
    });
}

test('Git excludes the Debug profile worker and rejects a tracked destination before writing', t => {
  const { root, run, file, remove } = setup(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '--quiet');
  file('rules.json', JSON.stringify(relayPolicy('android')));
  const flags = [...params, '--network-policy', '../rules.json', '--test-data'];
  const args = ['apply', ...flags, '--plan', run(['plan', ...flags]).digest];
  const { targetId, policy } = run(args);
  assert(policy.testData && policy.capabilities.includes('inspect'));
  const worker = '.rnbox/embedded/worker.cjs';
  assert(git('check-ignore', '-v', worker).includes(worker));
  git('add', '-f', worker);
  assert.equal(run(args, 1).file, worker);
  run(remove(targetId));
  assert(!existsSync(join(root, worker)));
  assert.equal(run(args, 1).file, worker);
  assert(!existsSync(join(root, credentials)));
});

test('v4 publication and withdrawal recover from both sides of rename and refuse foreign state', t => {
  const { run, file, read, root, home, remove } = setup(t, true);
  const rule = relayPolicy('android');
  const profile = JSON.stringify({ ...rule, routes: rule.routes.map(r => ({ ...r, extensions: ['transport', 'correlation'] })) });
  file('policy.json', profile);
  const gradle = 'android/app/build.gradle';
  const original = read(gradle);
  const before = tree(root);
  const flags = ['--operations', 'network,press,react', '--platform', 'android', '--port', '18762', '--network-policy', '../policy.json'];
  const preview = run(['plan', ...flags]);
  const args = ['apply', ...flags, '--plan', preview.digest];
  assert(preview.files.some((f: { path: string }) => f.path === gradle));
  assert.deepEqual(tree(root), before);
  assert(!existsSync(join(home, 'embedded')));
  file('policy.json', profile + '\n');
  assert.equal(run(args, 1).code, 'PLAN_CHANGED');
  file('policy.json', profile);
  const legacy = join(home, 'embedded/installations');
  const work = join(home, 'embedded/setup');
  const published = join(home, 'embedded/installations-v4');
  const journal = () => join(work, readdirSync(work).find(name => name.endsWith('.json'))!);
  run(args, 23, fault("to.endsWith('/android/app/build.gradle')"));
  const staged = JSON.parse(readFileSync(journal(), 'utf8'));
  const credentials = join(work, staged.installation.installationId, 'connection.json');
  const saved = readFileSync(credentials);
  writeFileSync(credentials, '{}');
  const partial = tree(root);
  assert.equal(run(args, 1).code, 'SETUP_CONFLICT');
  assert.deepEqual(tree(root), partial);
  writeFileSync(credentials, saved);
  const publish = "to.includes('/installations-v4/')";
  const withdraw = "from.includes('/installations-v4/')";
  run(args, 23, fault(publish, undefined, true));
  assert.deepEqual(readdirSync(published), []);
  run(args, 23, fault(publish));
  const { targetId, changed } = run(args);
  assert(!changed);
  assert.deepEqual(readdirSync(published), [targetId]);
  assert(!existsSync(legacy));
  const generated = read(gradle);
  file(gradle, generated.replace('RNBoxTrace begin', 'RNBoxTrace edited'));
  assert.equal(run(remove(targetId), 1).file, gradle);
  file(gradle, generated + '// local\n');
  run(remove(targetId), 23, fault(withdraw, undefined, true));
  assert.deepEqual(readdirSync(published), [targetId]);
  run(remove(targetId), 23, fault(withdraw));
  assert.deepEqual(readdirSync(published), []);
  const state = readFileSync(journal(), 'utf8');
  const installed = tree(root);
  const invalid = JSON.parse(state);
  invalid.files.push(invalid.files[0]);
  writeFileSync(journal(), JSON.stringify(invalid));
  run(remove(targetId), 1);
  assert.deepEqual(tree(root), installed);
  const foreign = JSON.parse(state);
  foreign.files.find((f: { path: string }) => f.path.endsWith('RNBoxV4.kt')).path = 'Example.js';
  writeFileSync(journal(), JSON.stringify(foreign));
  run(remove(targetId), 1);
  assert.deepEqual(tree(root), installed);
  writeFileSync(journal(), state);
  assert(run(remove(targetId)).removed);
  assert.equal(read(gradle), original + '// local\n');
  file(gradle, original);
  assert.deepEqual(tree(root), before);
});
