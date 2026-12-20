import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { Client } from '../src/client.js';
import { hostCommandSchema } from '../src/protocol.js';
import { project, temp } from './fixture.js';

test('daemon keeps scoped history for hidden sessions, follows and cancels, retains unknown action after disconnect', async t => {
  const home = temp(t);
  const root = project(t);
  const client = new Client(home);
  const { started: { connectUrl }, terminate } = await client.startOwned();
  t.after(terminate);
  const params = new URL(connectUrl).searchParams;
  const ws = new WebSocket('ws://127.0.0.1:' + params.get('port') + '/host', {
    headers: { authorization: 'Bearer ' + params.get('token') },
  });
  await once(ws, 'open');
  const write = (data: unknown) => ws.send(JSON.stringify(data));
  write({ version: 1, hostRunId: 'run', platform: 'android',
    capabilities: ['create', 'inspect', 'press', 'diagnostics'], sharedResources: [] });
  let sendA: (event: object) => void = () => assert.fail('A not created');
  ws.on('message', raw => {
    const { request } = hostCommandSchema.parse(JSON.parse(raw.toString()));
    const { version, op, hostRunId, requestId, sessionId, generation } = request;
    const envelope = { version, hostRunId, requestId, sessionId, generation };
    if (request.op === 'create') {
      const emit = (diagnostic: object) => write({ ...envelope, diagnostic });
      if (request.name === 'A') sendA = emit;
      emit({ source: 'react', code: 'REACT_COMMIT', stage: 'render', commitSeq: 1 });
    }
    if (op === 'press') return ws.close();
    write({ ...envelope, op, ok: true, ...(op === 'inspect' && { tree: {
      revision: 1, source: 'native', route: { name: 'Inbox', source: 'react' },
      nodes: [{ elementId: '1', testID: 'send', role: 'text', visibility: 'hidden', text: 'secret-value' }],
    } }) });
  });
  const pong = once(ws, 'pong');
  ws.ping();
  await pong;
  for (const name of ['A', 'B', 'C']) {
    assert.ok((await client.request({ op: 'create', name, project: root })).ok);
    assert.ok((await client.wait(name, { healthy: true, timeoutMs: 100 })).ok);
  }
  const initial = await client.logs('A');
  assert.ok(initial.ok);
  const ctrl = new AbortController();
  const stream = client.followLogs('A', { signal: ctrl.signal, since: initial.nextCursor });
  const incoming = stream.next();
  sendA({ code: 'JS_EXCEPTION', source: 'js', stage: 'runtime', message: 'secret-value' });
  sendA({ code: 'REACT_ERROR', source: 'react', stage: 'render' });
  const page = await incoming;
  assert.ok(!page.done && page.value.ok && page.value.events[0]?.code === 'REACT_ERROR');
  const cancelled = stream.next();
  ctrl.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [
    join(import.meta.dirname, '../../bin/rnbox'), ...args,
  ], { env: { ...process.env, RNBOX_HOME: home } });
  const { stdout } = await cli('errors', 'A', '--since', '0', '--json');
  assert.deepEqual(JSON.parse(stdout).events.map((e: { code: string }) => e.code), ['REACT_ERROR']);
  assert.match((await cli('health', 'A')).stdout, /unhealthy/);
  assert.equal(JSON.parse((await cli('errors', 'B', '--json')).stdout).events.length, 0);
  await assert.rejects(cli('errors', 'A', '--since', '-1'), { code: 2 });
  await assert.rejects(cli('wait', 'A', '--healthy', '--test-id', 'send'), { code: 2 });
  await assert.rejects(cli('wait', 'A', '--healthy', '--timeout-ms', '20'), { code: 1 });
  sendA({ source: 'hmr', code: 'HMR_APPLIED', stage: 'hmr', revisionId: 'aa' });
  sendA({ source: 'react', code: 'REACT_COMMIT', stage: 'render', revisionId: 'aa', commitSeq: 2 });
  assert.equal(JSON.parse((await cli('wait', 'A', '--healthy', '--json')).stdout).status, 'healthy');
  const reply = await client.request({ op: 'press', target: 'A', testID: 'send' });
  assert.ok(!reply.ok && 'error' in reply && reply.error.outcome === 'unknown');
  const report = await client.diagnose('A');
  assert.ok(report.ok);
  assert.equal(report.status, 'unknown');
  assert.equal(report.last.route?.name, 'Inbox');
  assert.equal(report.lastConfirmed?.op, 'inspect');
  assert.equal(report.lastFailure?.outcome, 'unknown');
  assert.equal(report.shared.at(-1)?.code, 'HOST_DISCONNECTED');
  assert.ok(!JSON.stringify(report).includes('secret-value'));
  const following = await cli('logs', 'A', '--follow', '--json');
  assert.ok(JSON.parse(following.stdout).ended);
});

test('SDK and CLI do not echo local socket paths in diagnostic failures', async t => {
  const home = join(temp(t), 'arbitrary-secret');
  const report = await new Client(home).health('A');
  assert.ok(!report.ok && report.code === 'DAEMON_UNAVAILABLE');
  assert.ok(!JSON.stringify(report).includes('arbitrary-secret'));
  await assert.rejects(promisify(execFile)(process.execPath, [
    join(import.meta.dirname, '../../bin/rnbox'), 'logs', 'A', '--json',
  ], { env: { ...process.env, RNBOX_HOME: home } }), (error: { stdout: string; stderr: string }) => {
    assert.equal(JSON.parse(error.stdout).code, 'DAEMON_UNAVAILABLE');
    return !(error.stdout + error.stderr).includes('arbitrary-secret');
  });
});
