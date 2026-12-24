import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { rmdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { commandSchema } from '../src/commands.js';
import { socketPath } from '../src/socket.js';
import { temp } from './fixture.js';

test('help explains shared selectors, Embedded lifecycle and named Hosted commands offline', async t => {
  const home = temp(t);
  for (const flag of ['--help', '-h']) {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [
      join(import.meta.dirname, '../../bin/rnbox'), flag,
    ], { cwd: home, env: { ...process.env, RNBOX_HOME: home, RNBOX_CONTEXT: 'missing' } });
    assert.equal(stderr, '');
    for (const item of ['rnbox --version', 'rnbox status', '--target', '--session', 'RNBOX_CONTEXT', '--stdin',
      'rnbox embedded doctor', 'rnbox embedded verify', 'rnbox inspect <name>'])
      assert(stdout.includes(item));
    assert.doesNotMatch(stdout, /rnbox embedded (plan|apply|remove|start|stop|policy|pair|revoke)\b/);
  }
});

test('the setup parser rejects invalid diagnostics without a project or a running daemon', async t => {
  const home = temp(t);
  for (const args of [['doctor', '--target', 'invalid'], ['verify', '--target', ''], ['verify', '--plan', 'digest']]) {
    await assert.rejects(promisify(execFile)(process.execPath, [
      join(import.meta.dirname, '../../bin/rnbox'), 'embedded', ...args, '--json',
    ], { cwd: home, env: { ...process.env, RNBOX_HOME: home } }), error => {
      const result = error as { code: number, stdout: string, stderr: string };
      assert.equal(result.code, 2);
      assert.equal(result.stderr, '');
      assert.equal(JSON.parse(result.stdout).code, 'INVALID_SETUP_REQUEST');
      return true;
    });
  }
});

test('CLI sends the same strict DevTools commands as the TS client and rejects stray flags', async t => {
  const home = temp(t);
  const path = socketPath(home);
  const server = createServer(socket => {
    socket.setEncoding('utf8');
    let data = '';
    socket.on('data', chunk => {
      data += chunk;
      if (!data.includes('\n')) return;
      const command = commandSchema.parse(JSON.parse(data));
      socket.end(JSON.stringify({ ok: true, command }) + '\n');
    });
  });
  server.listen(path);
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
    if (!path.startsWith(home)) rmdirSync(dirname(path));
  });
  async function cli(...args: string[]) {
    const { stdout } = await promisify(execFile)(process.execPath, [
      join(import.meta.dirname, '../../bin/rnbox'), ...args, '--json',
    ], { env: { ...process.env, RNBOX_HOME: home } });
    return JSON.parse(stdout).command;
  }
  const target = 'A';
  assert.deepEqual(await cli('show', target, '--switch', '--pin'), { op: 'show', target, switch: true, pin: true });
  assert.deepEqual(await cli('unpin', target), { op: 'unpin', target });
  assert.deepEqual(await cli('inspect', target, '--react'), { op: 'inspect', target, react: true });
  assert.deepEqual(await cli('react', target, '--component', 'Form', '--test-id', 'save'),
    { op: 'react', target, component: 'Form', testID: 'save' });
  assert.deepEqual(await cli('profile', target, 'start'), { op: 'profile', target, mode: 'start' });
  assert.deepEqual(await cli('network', target), { op: 'network', target, mode: 'read' });
  assert.deepEqual(await cli('back', target), { op: 'back', target });
  assert.deepEqual(await cli('wait', target, '--test-id', 'title', '--visibility', 'visible', '--changed-from', ''),
    { op: 'wait', target, testID: 'title', visibility: 'visible', changedFrom: '' });
  const address = ['--host-run-id', 'h1', '--session-id', 's1', '--generation', '1'];
  assert.deepEqual(await cli('trace', ...address, 'fill', '--test-id', 'title', '--text', '',
    '--until-test-id', 'result', '--until', 'Saved', '--until-route', 'Form', '--timeout-ms', '3000'),
  { op: 'trace', target: { hostRunId: 'h1', sessionId: 's1', generation: 1 }, timeoutMs: 3000,
    action: { op: 'fill', testID: 'title', text: '' }, until: { testID: 'result', text: 'Saved', route: 'Form' } });
  for (const args of [['screenshot', target], ['screenshot', target, '--out', 'x', '--wait', 'now'],
    ['screenshot', target, '--out', 'x', '--pin'], ['session', 'list', '--pin'], ['hide', target, '--switch'],
    ['diff','a','b','--out','c','--threshold','256'], ['diff','a','b','--out','c','--mask','{}'],
    ['trace', target, 'press'], ['trace', target, 'back', '--text', 'x'],
    ['react', target, '--value', 'x'], ['inspect', target, '--until', 'x'], ['network', target, 'start'],
    ['profile', target, '--react'], ['wait', target, '--absent'], ['back', target, ...address], ['session', 'reset', target, ...address]]) {
    await assert.rejects(cli(...args), { code: 2 });
  }
});

test('a legacy daemon receives no guarded command, including from the CLI', async t => {
  const { Client } = await import('../src/client.js');
  const home = temp(t);
  const path = socketPath(home);
  const calls: string[] = [];
  const server = createServer(socket => {
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      data += chunk;
      if (!data.includes('\n')) return;
      const { op } = JSON.parse(data);
      calls.push(op);
      if (calls.length === 3) return socket.end(JSON.stringify({ ok: false, reason: 'Server is shutting down' }) + '\n');
      if (calls.length === 4) return;
      socket.end(JSON.stringify({ ok: true, op, host: { version: 1, hostRunId: 'old', capabilities: ['create', 'reset'],
        sharedResources: ['mmkv'] }, sessions: [] }) + '\n');
    });
  });
  server.listen(path);
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
    if (!path.startsWith(home)) rmdirSync(dirname(path));
  });
  const client = new Client(home);
  const result = await client.request({ op: 'reset', target: 'A', requireIsolated: ['mmkv', 'asyncStorage'] });
  assert.ok(!result.ok && 'error' in result && result.error.code === 'UNSUPPORTED');
  assert.equal(result.error.outcome, 'rejected');
  assert.deepEqual(result.error.resources, { mmkv: 'shared', asyncStorage: 'unknown' });
  const run = (...args: string[]) => promisify(execFile)(process.execPath,
    [join(import.meta.dirname, '../../bin/rnbox'), 'session', ...args, '--json'],
    { env: { ...process.env, RNBOX_HOME: home } });
  await assert.rejects(run('create', 'A', '--require-isolated', 'mmkv,files'), (error: any) => {
    assert.equal(error.code, 1);
    const refusal = JSON.parse(error.stdout);
    assert.equal(refusal.error.code, 'UNSUPPORTED');
    assert.deepEqual(refusal.error.resources, { mmkv: 'shared', files: 'unknown' });
    return true;
  });
  for (const args of [['create', 'A', '--require-isolated', ''], ['reset', 'A', '--require-isolated', 'mmkv,mmkv'],
    ['reset', 'A', '--require-isolated', 'wrong'], ['destroy', 'A', '--require-isolated', 'cookies'],
    ['create', 'A', '--require-isolated', 'mmkv', '--require-isolated', 'asyncStorage']]) {
    await assert.rejects(run(...args), { code: 2 });
  }
  const guarded = { op: 'reset' as const, target: 'A', requireIsolated: ['asyncStorage' as const] };
  assert.deepEqual(await client.request(guarded),
    { ok: false, reason: 'Server is shutting down' });
  const slow = await client.request({ ...guarded, timeoutMs: 100 });
  assert.ok(!slow.ok && 'code' in slow && slow.code === 'TIMEOUT');
  assert.deepEqual(calls, ['list', 'list', 'list', 'list']);
});
