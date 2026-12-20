import assert from 'node:assert/strict';
import { realpathSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { socketPath } from '../src/socket.js';
import { temp, project } from './fixture.js';
import test from 'node:test';
import { commandSchema, type Address, type Command } from '../src/commands.js';

const load = (name: string) => import(new URL('../../compatibility/' + name + '.mjs', import.meta.url).href);
const { Sessions } = await load('sessions');
const { probe } = await load('scenario');
const { disposable } = await load('refresh');
const { projects } = await load('contract');

const roots = ['/a', '/b', '/c'];
const spec = { platform: 'android', profile: 'storage' };
const host = { hostRunId: 'host', platform: 'android', sharedResources: ['mmkv'] };
const metadata = { image: { platform: 'android' } };
const storage = { id: 'mmkv', evidence: 'storage' };
type Slot = Address & { project: string; name: string; count: number; input: string; last: string; value: string };

class Model {
  slots = new Map<string, Slot>();
  serial = 0;
  shared = false;
  sharedValue = '';
  fail = '';
  retired = 0;
  revision = 'v1';
  requests: Command[] = [];

  async request(cmd: Command, signal: AbortSignal) {
    this.requests.push(cmd);
    if (cmd.op === 'press' && this.retired > 0) {
      this.retired--;
      return { ok: false, error: { code: 'STALE_REF', outcome: 'rejected' } };
    }
    if (cmd.op === 'fill' && (this.fail === 'rejected' || this.fail === 'unknown')) {
      const outcome = this.fail;
      this.fail = '';
      return { ok: false, error: { code: 'STALE_REF', outcome } };
    }
    signal.throwIfAborted();
    if (cmd.op === 'list') return { ok: true, host, window: { owner: null },
      sessions: Array.from(this.slots.values(), s => ({ ...s, metroAlive: true, metroPid: s.project, shown: false })) };
    if (cmd.op === 'create') {
      const slot = { hostRunId: 'host', sessionId: String(++this.serial), generation: 1,
        project: cmd.project, name: cmd.name, count: 0, input: '', last: '', value: '' };
      this.slots.set(slot.sessionId, slot);
      if (this.fail === 'create' && cmd.project === '/b') throw new Error('lost reply');
      return { ok: true, ...slot };
    }
    assert.ok('target' in cmd && typeof cmd.target === 'object');
    const s = this.slots.get(cmd.target.sessionId)!;
    assert.equal(cmd.target.generation, s.generation);
    assert.equal(cmd.target.hostRunId, host.hostRunId);
    switch (cmd.op) {
      case 'reset':
        s.count = 0;
        s.generation++;
        if (this.fail === 'reset') throw new Error('lost reply');
        return { ok: true, nextGeneration: s.generation };
      case 'destroy':
        this.slots.delete(s.sessionId);
        break;
      case 'fill':
        s.input = cmd.text;
        break;
      case 'press':
        if ('testID' in cmd && cmd.testID === 'pg-run' && this.fail !== 'noop') {
          s.count++;
          s.value = s.last = this.sharedValue = s.input;
        } else if ('testID' in cmd && cmd.testID === 'pg-read') {
          s.count++;
          s.last = this.shared ? this.sharedValue : s.value;
        }
        break;
      case 'inspect':
      case 'wait': {
        const fields = {
          profile: 'storage', input: s.input, result: s.last, count: String(s.count), detail: this.fail === 'event' ? 'No completion event within 20 seconds' : 'read',
          status: this.fail === 'mount' || (this.fail === 'event' && s.count > 0) ? 'error' : s.count === 0 ? 'idle' : s.last ? 'done' : 'empty',
          revision: s.project === '/a' || this.fail === 'broadcast' ? this.revision : 'v1',
        };
        const nodes = Object.entries(fields).map(([id, text]) => ({ testID: 'pg-' + id, text }));
        if (cmd.op === 'wait' && 'testID' in cmd && !nodes.some(n => n.testID === cmd.testID && n.text === cmd.text)) {
          return { ok: false, error: { code: 'TIMEOUT' } };
        }
        return { ok: true, tree: { nodes } };
      }
      default: throw new Error('Unexpected command');
    }
    return { ok: true };
  }

  async screenshot() {
    if (this.fail === 'screenshot') throw new Error('secret-value');
    return { ok: true, metadata };
  }
}

async function exercise(client: Model) {
  const api = new Sessions(client, 5_000);
  await api.attach(spec, roots);
  return probe(api, { spec, roots, out: '/tmp', async refresh(observe: () => Promise<void>) {
    client.revision = 'v2';
    try { await observe(); } finally { client.revision = 'v1'; }
  } }, storage);
}

test('N sessions check state after every lifecycle transition and leave foreign sessions alive', async () => {
  const client = new Model();
  await client.request({ op: 'create', name: 'other', project: '/other' }, new AbortController().signal);
  const result = await exercise(client);
  assert.equal(result.stage, 'complete');
  assert.equal(result.sharedData, undefined);
  assert.equal(result.hmr, true);
  for (const stage of ['reset', 'recreate']) {
    assert.ok(result.observations.some((o: Record<string, unknown>) =>
      o.stage === stage && o.index === 0 && o.action === 'run' && o.expected === o.observed));
  }
  assert.deepEqual(result.cleanup, []);
  assert.deepEqual([...client.slots.keys()], ['1']);
  assert.ok(!client.requests.some(c => c.op === 'stop'));
});

test('shared MMKV is observed after neighboring write and again after reset and recreate', async () => {
  const client = new Model();
  client.shared = true;
  const result = await exercise(client);
  assert.equal(result.stage, 'complete');
  assert.equal(result.sharedData, true);
  for (const stage of ['hidden', 'reset', 'recreate']) {
    assert.ok(result.observations.some((o: Record<string, unknown>) =>
      o.stage === stage && o.index === 0 && o.action === 'read' && o.observed !== o.expected));
  }
});

for (const fail of ['create', 'reset', 'screenshot', 'noop', 'broadcast']) {
  test('failed ' + fail + ' cannot pass, including lost replies', async () => {
    const client = new Model();
    client.fail = fail;
    const result = await exercise(client);
    assert.ok(result.error);
    assert.doesNotMatch(JSON.stringify(result), /secret-value/);
    assert.deepEqual(result.cleanup, []);
    assert.equal(client.slots.size, 0);
  });
}

test('cleanup uses remaining deadline and cannot delete a replacement by name', async () => {
  const client = new Model();
  const api = new Sessions(client, 5000);
  await api.attach(spec, roots);
  const first = await api.create('/a');
  await api.create('/b');
  const s = client.slots.get(first.target.sessionId)!;
  client.slots.delete(s.sessionId);
  client.slots.set('new', { ...s, sessionId: 'new' });
  api.workEnd = performance.now() - 1;
  await assert.rejects(api.list(), /DEADLINE/);
  assert.deepEqual(await api.cleanup(), [{ name: first.name, code: 'SESSION_CHANGED' }]);
  assert.deepEqual([...client.slots.keys()], ['new']);
});

test('HMR requires an explicit generated copy and restores bytes even after failure', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rnbox-disposable-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'src'));
  const file = join(root, 'src', 'Revision.tsx');
  const marker = join(root, '.playground-generated.json');
  const source = "const text = 'v1';\n";
  writeFileSync(file, source);
  writeFileSync(join(root, 'package.json'), '{"name":"native-playground"}');
  const data = { schemaVersion: 1, profile: 'storage', root, disposable: false };
  writeFileSync(marker, JSON.stringify(data));
  assert.throws(() => disposable(root, root, 'storage'));
  writeFileSync(marker, JSON.stringify({ ...data, disposable: true }));
  assert.throws(() => disposable(root, root, 'full'));
  const refresh = disposable(root, root, 'storage');
  await assert.rejects(refresh(async () => {
    assert.equal(readFileSync(file, 'utf8'), source.replace('v1', 'v2'));
    throw new Error('cancel');
  }), /cancel/);
  assert.equal(readFileSync(file, 'utf8'), source);
  await assert.rejects(refresh(async () => {
    renameSync(file, file + '.old');
    writeFileSync(file, source.replace('v1', 'v2'));
  }), /CONCURRENT_REVISION_EDIT/);
  assert.equal(readFileSync(file, 'utf8'), source.replace('v1', 'v2'));
  rmSync(file);
  symlinkSync(marker, file);
  assert.throws(() => disposable(root, root, 'storage'));
  assert.throws(() => projects([root, root], spec));
});

test('standalone runner uses the actual SDK wire format and writes fresh private artifacts', async t => {
  const home = temp(t);
  const path = socketPath(home);
  const client = new Model();
  const fixture = readFileSync(new URL('../../examples/screen-android.jsonl', import.meta.url), 'utf8');
  const { image, png } = JSON.parse(fixture.split('\n')[10]!);
  const server = createServer(socket => {
    let data = '';
    socket.setEncoding('utf8').on('data', async chunk => {
      data += chunk;
      if (!data.includes('\n')) return;
      const command = commandSchema.parse(JSON.parse(data));
      const reply = command.op === 'screenshot' ? { ok: true, op: 'screenshot', png,
        metadata: { ...command.target as Address, image, requestId: 'sample', reactNative: '0.88.2' } }
        : await client.request(command, new AbortController().signal);
      socket.end(JSON.stringify(reply) + '\n');
    });
  });
  server.listen(path);
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
    if (!path.startsWith(home)) rmSync(dirname(path), { recursive: true });
  });
  const roots = [project(t), project(t)];
  for (const root of roots) writeFileSync(join(root, 'package.json'), '{"name":"native-playground"}');
  const file = join(home, 'contract.json');
  writeFileSync(file, JSON.stringify({
    schemaVersion: 1, versions: { 'react-native': '0.88.2' },
    profiles: Object.fromEntries(['minimal', 'navigation', 'storage', 'animation', 'rendering', 'full']
      .map(key => [key, ['control']])),
    scenarios: { control: { package: 'react-native', operation: 'commit', requires: [], evidence: 'state', result: 'input' } },
  }));
  const out = join(home, 'report');
  const args = [join(import.meta.dirname, '../../compatibility/run.mjs'), '--contract', file,
    '--home', home, '--platform', 'android', '--profile', 'storage', '--out', out,
    '--timeout-ms', '5000', ...roots.flatMap(root => ['--project', root])];
  const { stdout } = await promisify(execFile)(process.execPath, args);
  const row = JSON.parse(stdout).rows[0];
  assert.equal(row.rnbox, 'passed');
  assert.equal(row.status, 'unverified');
  assert.equal(readFileSync(join(out, 'control.png')).toString('base64'), png);
  assert.equal(client.slots.size, 0);
  await assert.rejects(promisify(execFile)(process.execPath, args), { code: 2 });
});

test('mount failures are surfaced and only rejected stale actions are retried', async () => {
  const client = new Model();
  client.fail = 'mount';
  assert.equal((await exercise(client)).error.code, 'MOUNT_FAILED');
  client.fail = 'unknown';
  assert.equal((await exercise(client)).error.code, 'STALE_REF');
  assert.equal(client.requests.filter(cmd => cmd.op === 'fill').length, 1);
  client.fail = 'rejected';
  assert.equal((await exercise(client)).stage, 'complete');
});

test('missing native completion is distinct from a transport timeout', async () => {
  const client = new Model();
  client.fail = 'event';
  assert.equal((await exercise(client)).error.code, 'EVENT_TIMEOUT');
});

test('a moving view may retire several snapshots but retries stay bounded', async () => {
  const moving = new Model();
  moving.retired = 3;
  assert.equal((await exercise(moving)).stage, 'complete');
  const stalled = new Model();
  stalled.retired = 20;
  assert.equal((await exercise(stalled)).error.code, 'STALE_REF');
  assert.equal(stalled.requests.filter(cmd => cmd.op === 'press').length, 5);
});
