import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { temp } from './fixture.js';

const execute = promisify(execFile);
const manifest = JSON.stringify({ schemaVersion: 1, channel: 'stable', packages: [
  { name: '@rnbox/performance', version: '1.1.0', clientRange: '^1.0.0', reason: 'profile-accuracy' },
] });

// Test-only interception in a fresh process. Production still accepts HTTPS only.
// Preserve the path, signal, headers, response stream and the actual detached worker.
const transport = `
  import https from 'node:https';
  import http from 'node:http';
  import { syncBuiltinESMExports } from 'node:module';
  https.get = (address, options, done) => http.get(address.replace('https:', 'http:'), options, done);
  syncBuiltinESMExports();
`;
const parent = `
  import cp from 'node:child_process';
  import { syncBuiltinESMExports } from 'node:module';
  const spawn = cp.spawn;
  const children = [];
  cp.spawn = (file, args, opts) => {
    const child = spawn(file, ['--import', 'data:text/javascript;base64,${Buffer.from(transport).toString('base64')}', ...args], opts);
    children.push({ pid: child.pid, keys: Object.keys(opts.env).sort() });
    return child;
  };
  syncBuiltinESMExports();
  const api = await import('./dist/src/updates/index.js');
  const { installedFixture } = await import('./dist/test/skills-fixture.js');
  const report = await api[process.argv[1]]({ installed: installedFixture('1.0.7') });
  console.log(JSON.stringify({ report, children }));
`;

async function until(predicate: () => boolean, timeout = 5000) {
  const end = performance.now() + timeout;
  while (!predicate()) {
    if (performance.now() >= end) assert.fail('worker did not reach expected state');
    await delay(20);
  }
}

function exited(pid: number) {
  try { process.kill(pid, 0); return false; }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH'; }
}

async function fixture(t: TestContext) {
  const home = temp(t);
  const requests: { response: ServerResponse, raw: string }[] = [];
  const server = createServer((request, response) => {
    requests.push({ response, raw: JSON.stringify([request.method, request.url, request.headers]) });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = 'https://127.0.0.1:' + address.port + '/releases.json';
  async function run(method = 'scheduleUpdates', disabled = false) {
    const { stdout, stderr } = await execute(process.execPath, ['--input-type=module', '-e', parent, method], {
      timeout: 8000,
      env: { RNBOX_HOME: home, RNBOX_UPDATE_SOURCE: url, RNBOX_CONTEXT: 'project-canary', SECRET: 'secret-canary',
        ...(disabled && { RNBOX_NO_UPDATE_CHECK: '1' }) },
    });
    assert.equal(stderr, '');
    const output = JSON.parse(stdout);
    for (const child of output.children)
      assert.deepEqual(child.keys, ['RNBOX_HOME', 'RNBOX_UPDATE_CHANNEL', 'RNBOX_UPDATE_ID', 'RNBOX_UPDATE_SOURCE']);
    return output;
  }
  const dir = join(home, 'updates');
  function age(field: 'pending' | 'success') {
    const file = join(dir, readdirSync(dir).find(name => name.endsWith('.json'))!);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    data[field].at -= 86_400_000;
    writeFileSync(file, JSON.stringify(data));
  }
  function checkPrivacy() {
    for (const name of readdirSync(dir)) {
      const data = readFileSync(join(dir, name), 'utf8');
      assert.ok(!data.includes(home) && !data.includes('canary') && !data.includes(url) && !data.includes('1.0.7'));
    }
    for (const request of requests) {
      const [method, path, headers] = JSON.parse(request.raw);
      assert.equal(method, 'GET');
      assert.equal(path, '/releases.json');
      assert.deepEqual(Object.keys(headers).sort(), ['connection', 'host']);
      assert.ok(!request.raw.includes('canary') && !request.raw.includes('1.0.7') && !request.raw.includes(home));
    }
  }
  return { run, requests, age, checkPrivacy };
}

test('concurrent cold catalogs exit while the reply is blocked, one request per TTL', async t => {
  const { run, requests, age, checkPrivacy } = await fixture(t);
  assert.equal((await run('readUpdates')).report.state, 'unknown');
  assert.equal((await run('scheduleUpdates', true)).report.state, 'disabled');
  assert.equal(requests.length, 0);
  const results = await Promise.all(Array.from({ length: 6 }, () => run()));
  const children = results.flatMap(r => r.children);
  assert.equal(children.length, 1);
  assert.ok(results.every(r => r.report.state === 'pending'));
  await until(() => requests.length > 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.response.destroyed, false);
  assert.equal((await run()).children.length, 0);
  requests[0]!.response.end(manifest);
  await until(() => exited(children[0].pid));
  for (const method of ['scheduleUpdates', 'checkUpdates', 'readUpdates']) {
    const next = await run(method);
    assert.equal(next.report.state, 'fresh');
    assert.equal(next.report.items[0].level, 'recommended');
    assert.equal(next.children.length, 0);
  }
  assert.equal(requests.length, 1);
  age('success');
  const refresh = await run();
  await until(() => requests.length >= 2);
  requests[1]!.response.end(manifest);
  await until(() => exited(refresh.children[0].pid));
  assert.equal((await run('readUpdates')).report.state, 'fresh');
  assert.equal(requests.length, 2);
  checkPrivacy();
});

test('interrupted worker lease expires, timeout exits, failed fetch backs off', async t => {
  const { run, requests, age, checkPrivacy } = await fixture(t);
  const first = await run();
  await until(() => requests.length === 1);
  const pid = first.children[0].pid;
  process.kill(pid, 'SIGKILL');
  await until(() => exited(pid));
  assert.equal((await run()).children.length, 0);
  age('pending');
  const retry = await run('checkUpdates');
  assert.equal(retry.report.state, 'unknown');
  assert.equal(retry.children.length, 1);
  await until(() => exited(retry.children[0].pid));
  assert.equal(requests.length, 2);
  assert.equal((await run()).children.length, 0);
  assert.equal(requests.length, 2);
  checkPrivacy();
});
