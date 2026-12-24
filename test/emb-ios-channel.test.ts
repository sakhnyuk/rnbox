import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { discover, metroChannel, select } from '@rnbox/client/session-channel';
import { metro } from './embedded-fixture.js';
import { execFileSync, spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { temp } from './fixture.js';

for (const [source, description] of [
  ['ownership', 'rejects foreign roots, stale attachments and callback replacement'],
  ['metrics', 'preserves handler behavior during revoke, reconnect and invalidation'],
]) {
  test('iOS ' + description, { skip: process.platform !== 'darwin', timeout: 30000 }, t => {
    const exe = join(temp(t), 'test');
    execFileSync('xcrun', ['clang++', '-std=c++20', '-fobjc-arc', '-framework', 'Foundation',
      resolve('test/emb-ios-' + source + '.mm'), '-o', exe]);
    execFileSync(exe);
  });
}

test('native iOS uses only the serving Metro port, handles cancellation and retires its target', {
  skip: process.platform !== 'darwin', timeout: 35000,
}, async t => {
  const exe = join(temp(t), 'peer');
  execFileSync('xcrun', ['clang++', '-std=c++20', '-fobjc-arc', '-framework', 'Foundation',
    resolve('test/emb-ios-peer.mm'), '-o', exe]);
  const app = await metro(t);
  const metrics = createRequire(import.meta.url)(resolve('src/devtools/network-trace-wire.cjs'))('ios');
  const child = spawn(exe, [], { stdio: ['pipe','pipe','inherit'] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const done = once(child, 'exit');
  const blocked = once(child.stdout, 'data');
  child.stdin.end(JSON.stringify({ url: 'http://localhost:' + app.port + '/index.bundle?dev=true',
    projectId: app.hello.projectId, version: app.hello.packageVersion, measures: metrics.measures, stall: true }));
  for (let i = 0; i < 200 && child.exitCode === null && !(await discover(app.root)).length; ++i) await delay(25);
  const selected = select(await discover(app.root));
  assert.equal(selected.peer.platform, 'ios');
  const other = await app.attach();
  await other.publish();
  const peers = await discover(app.root);
  assert.equal(peers.length, 2);
  assert.throws(() => select(peers));
  const channel = metroChannel(select(peers, selected.peer.binding.targetId));
  const snapshot = { appState: 'active', nodes: [] };
  assert.deepEqual(await channel.call({op:'inspect'}, 2000), snapshot);
  const ref = { runtime: selected.peer.binding.runtime, root: randomUUID(), element: randomUUID(), testID: 'auth-submit' };
  assert.equal(String((await blocked)[0]).trim(), 'blocked');
  await assert.rejects(channel.call({op:'press', ref:{...ref, testID:'expired'}}, 250),
    { code:'TIMEOUT', outcome:'unknown' });
  // Let the UI resume and the next long poll sit idle beyond the write budget.
  await delay(1800);
  assert.equal(child.exitCode, null);
  assert.deepEqual(await channel.call({op:'press', ref:{...ref, testID:'ordinary'}}, 400),
    { method:'native', handlerDelivered:'unknown', changeObserved:'unknown', nativeConfirmed:'unknown' });
  const cancel = once(child.stdout, 'data');
  await assert.rejects(channel.call({op:'press', ref}, 250), { outcome: 'unknown' });
  assert.equal(String((await cancel)[0]).trim(), 'cancel');
  await app.close();
  const fresh = await metro(t, app.root, app.port);
  for (let i = 0; i < 200 && child.exitCode === null && !(await discover(fresh.root)).length; ++i) await delay(25);
  const next = select(await discover(fresh.root));
  assert.equal(next.peer.binding.runtime, selected.peer.binding.runtime);
  assert.notEqual(next.peer.binding.connectionId, selected.peer.binding.connectionId);
  await assert.rejects(channel.status(1000));
  assert.deepEqual(await metroChannel(next).call({op:'inspect'}, 2000), snapshot);
  assert.equal((await done)[0], 0);
  assert.deepEqual(await discover(app.root), []);

  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    assert.equal(req.url, '/__rnbox/v7');
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers['accept-encoding'], 'identity');
    assert.equal(req.headers['x-rnbox-native'], '7');
    if (requests === 4) return req.socket.destroy();
    if (requests === 5) return res.writeHead(200, { 'Content-Type':'application/json', 'Content-Length':1048577 }).end();
    if (requests === 6) return res.writeHead(200, { 'Content-Type':'application/json' }).end(Buffer.from([123,255,125]));
    if (requests === 1) return res.writeHead(307, { Location: '/elsewhere' }).end();
    res.writeHead(200, {'Content-Type':'application/json'});
    if (requests === 2) return res.end('invalid');
    res.write('{"large":"');
    res.end('x'.repeat(1048576) + '"}');
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0,'127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  for (const status of [307,400,0,0,0,400]) {
    const worker = spawn(exe, [], {stdio: ['pipe','ignore','inherit']});
    const complete = once(worker, 'exit');
    worker.stdin.end(JSON.stringify({ mode:'negative', url:'http://127.0.0.1:' + address.port + '/bundle', status }));
    assert.equal((await complete)[0], 0);
  }
  assert.equal(requests, 6);

  const local = createServer((req, res) => {
    assert.equal(req.headers.host, '[::1]:' + req.socket.localPort);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"chunked":');
    res.end('true}');
  });
  t.after(() => { local.close(); local.closeAllConnections(); });
  local.listen(0, '::1');
  await once(local, 'listening');
  const v6 = local.address();
  assert(v6 && typeof v6 !== 'string');
  const peer = spawn(exe, [], {stdio: ['pipe','ignore','inherit']});
  const completed = once(peer, 'exit');
  peer.stdin.end(JSON.stringify({ mode:'chunked', url:'http://[::1]:' + v6.port + '/bundle', status:200 }));
  assert.equal((await completed)[0], 0);
});
