import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { MetroPool } from '../src/metro.js';
import { relayProject } from '../src/project.js';
import { project, temp } from './fixture.js';

test('each real worktree gets one loopback Metro until its last owner leaves', async t => {
  const pool = new MetroPool();
  const a = project(t);
  const b = project(t);
  const alias = join(temp(t), 'alias');
  symlinkSync(a, alias);
  const one = pool.acquire(relayProject(a));
  const two = pool.acquire(relayProject(alias));
  const other = pool.acquire(relayProject(b));
  t.after(async () => { await Promise.all([one.release(), two.release(), other.release()]); });
  assert.equal(one.pid, two.pid);
  assert.notEqual(one.pid, other.pid);
  const runtime = await one.ready;
  assert.deepEqual(runtime, await two.ready);
  assert.equal(runtime.componentName, 'Example');
  assert.match(runtime.bundleUrl, /^http:\/\/10\.0\.2\.2:\d+\/index\.bundle\?platform=android&dev=true/);
  const local = (url: string) => fetch(url.replace('10.0.2.2', '127.0.0.1')).then(r => r.text());
  await one.release();
  assert.equal(await local(runtime.bundleUrl), a);
  await two.release();
  await assert.rejects(local(runtime.bundleUrl));
  assert.equal(await local((await other.ready).bundleUrl), b);
  await other.release();
  assert.equal(other.alive, false);
});

test('component, dependency profile and startup errors fail explicitly', async t => {
  const root = project(t, 'error');
  const lease = new MetroPool().acquire(relayProject(root));
  await assert.rejects(lease.ready, (error: Error) => {
    assert.doesNotMatch(error.message, /test config failed/);
    assert.match(error.message, /METRO_START/);
    return true;
  });
  await lease.release();
  writeFileSync(join(root, 'app.json'), '{}');
  assert.throws(() => relayProject(root), /app.json.name/);
  writeFileSync(join(root, 'node_modules/react-native-screens/package.json'),
    JSON.stringify({ name: 'react-native-screens', version: '4.30.0' }));
  assert.throws(() => relayProject(root), /4.30.0/);
});

test('native dependency checks use the selected platform', t => {
  const root = project(t);
  const path = join(root, 'package.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  manifest.dependencies.extra = '1.0.0';
  writeFileSync(path, JSON.stringify(manifest));
  const dir = join(root, 'node_modules', 'extra');
  mkdirSync(join(dir, 'android'), { recursive: true });
  assert.throws(() => relayProject(root), /android: extra/);
  assert.equal(relayProject(root, 'ios').platform, 'ios');
  writeFileSync(join(dir, 'Extra.podspec'), '');
  assert.throws(() => relayProject(root, 'ios'), /ios: extra/);
});

test('iOS checks hoisted dependencies even when package.json is private', t => {
  const parent = temp(t);
  const root = join(parent, 'relay');
  renameSync(project(t), root);
  const path = join(root, 'package.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  manifest.dependencies.extra = '1.0.0';
  writeFileSync(path, JSON.stringify(manifest));
  const dir = join(parent, 'node_modules', 'extra');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ exports: './index.js' }));
  assert.equal(relayProject(root, 'ios').platform, 'ios');
  writeFileSync(join(dir, 'Extra.podspec'), '');
  assert.throws(() => relayProject(root, 'ios'), /ios: extra/);
});

test('a synchronous fork failure is attributed to the pending create before a lease exists', () => {
  const order: string[] = [];
  const pool = new MetroPool(false, ({workerId, event}) => order.push(event.code + ':' + workerId));
  assert.throws(() => pool.acquire({root: 'invalid\0cwd', componentName: 'Example', platform: 'ios'},
    id => order.push(id)), /METRO_START/);
  assert.equal(order.length, 2);
  assert.equal(order[1], 'METRO_START:' + order[0]);
});

test('Expo rewrites both local and HMR entry URLs and refuses direct dev launcher APIs', async t => {
  const root = project(t);
  const dir = join(root, 'node_modules/@expo/metro');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(root, 'node_modules/expo'));
  writeFileSync(join(root, 'node_modules/expo/package.json'), '{}');
  writeFileSync(join(dir, 'package.json'), '{}');
  writeFileSync(join(root, 'node_modules/metro/index.js'), `
    const assert = require('node:assert/strict');
    exports.loadConfig = ({cwd}) => ({projectRoot:cwd, resolver:{}, server:{rewriteRequestUrl:u=>u+'#router'}});
    exports.runServer = config => {
      for (const base of ['', 'http://localhost:8765']) {
        assert.equal(config.server.rewriteRequestUrl(base + '/index.bundle?platform=ios'),
          base + '/.expo/.virtual-metro-entry.bundle?platform=ios#router');
      }
      assert.throws(() => config.resolver.resolveRequest({}, 'expo-dev-menu', 'ios'), /launcher/);
      assert.equal(config.resolver.resolveRequest({resolveRequest:(_,n)=>n}, 'expo-router', 'ios'), 'expo-router');
      return {httpServer:{address:()=>({port:8765}),on(){},close(){process.exit()}}};
    };
  `);
  const lease = new MetroPool().acquire({ root, componentName: 'main', platform: 'ios', expo: {} });
  t.after(() => lease.release());
  assert.equal((await lease.ready).bundleUrl, 'http://127.0.0.1:8765/index.bundle?platform=ios&dev=true&minify=false&lazy=false');
});
