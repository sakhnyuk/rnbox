import test from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commandSchema } from '../dist/src/commands.js';
import { Sessions } from './sessions.mjs';
import { prepare, projects } from './hosts/fixtures.mjs';
import { exercise } from './hosts/live.mjs';

test('copies ignore absolute location, verify locks and restore HMR even on cancellation', async t => {
  const source = mkdtempSync(join(tmpdir(), 'lab-'));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  const origin = join(source, 'origin');
  const roots = ['A', 'B'].map(name => join(source, name));
  mkdirSync(join(origin, 'scripts'), { recursive: true });
  writeFileSync(join(origin, 'scripts/generate-expo.mjs'), `
    import { mkdirSync, writeFileSync } from 'node:fs';
    const root = process.argv[3];
    mkdirSync(root);
    mkdirSync(root + '/src');
    writeFileSync(root + '/src/Revision.tsx', 'v1');
    writeFileSync(root + '/package.json', '{"dependencies":{"react":"19.3.0"}}');
    writeFileSync(root + '/package-lock.json', '{"packages":{"node_modules/react":{"version":"19.3.0"}}}');
    writeFileSync(root + '/app.json', '{"expo":{"plugins":["expo-router","expo-dev-client"]}}');
  `);
  const profile = 'expo-plugin';
  assert.throws(() => prepare({ profile, source: origin, out: join(origin, 'copy') }));
  const hash = prepare({ profile, source: origin, out: roots[0] });
  assert.equal(prepare({ profile, source: roots[0], out: roots[1], copy: true }), hash);
  const files = roots.map(root => {
    mkdirSync(join(root, 'node_modules/react'), { recursive: true });
    writeFileSync(join(root, 'node_modules/react/package.json'), '{"name":"react","version":"19.3.0"}');
    return join(root, 'src/Revision.tsx');
  });
  const { refresh } = projects(roots, profile);
  await assert.rejects(refresh(async () => {
    assert.deepEqual(files.map(file => readFileSync(file, 'utf8')), ['v2', 'v1']);
    throw new Error('cancelled');
  }), /cancelled/);
  assert.deepEqual(files.map(file => readFileSync(file, 'utf8')), ['v1', 'v1']);
  writeFileSync(join(roots[1], 'node_modules/react/package.json'), '{"name":"react","version":"19.4.0"}');
  assert.throws(() => projects(roots, profile), /LOCK_MISMATCH/);
  linkSync(files[0], join(source, 'alias'));
  await assert.rejects(refresh(async () => {}), /UNSAFE_REVISION/);
  assert.equal(readFileSync(files[0], 'utf8'), 'v1');
});

// Model only the public commands used by the lab. The real transport is covered
// by the SDK tests. This does not stand in for live host evidence.
function model(profile, broken) {
  const relay = profile.startsWith('relay');
  const prefix = relay ? 'injected-' : 'pg-';
  const host = { platform: 'ios', hostRunId: 'run' };
  const sessions = new Map();
  let serial = 0;
  let owner = null;
  const initial = () => ({ count: '0', revision: 'v1', reads: '0', storage: 'empty', 'open-probe': 'home', 'task-101': 'seed' });
  const client = {
    async request(input) {
      const { op, target, testID, text } = commandSchema.parse(input);
      const state = sessions.get(target?.sessionId);
      const fields = state?.fields;
      const id = testID?.replace(prefix, '');
      const success = { ok: true };
      switch (op) {
        case 'list': return { ...success, host, sessions: [...sessions.values()], window: { owner, pinned: false } };
        case 'create': {
          const address = { sessionId: String(++serial), hostRunId: host.hostRunId, generation: 1 };
          sessions.set(address.sessionId, { ...address, name: input.name, project: input.project, fields: initial() });
          return { ...success, ...address };
        }
        case 'show': owner = target; break;
        case 'hide': owner = null; break;
        case 'destroy': sessions.delete(target.sessionId); break;
        case 'reset': {
          state.fields = { ...initial(), storage: fields.storage };
          return { ...success, nextGeneration: ++state.generation };
        }
        case 'wait':
          if (input.absent) assert(!Object.hasOwn(fields, id));
          else if (text !== undefined) assert.equal(fields[id], text);
          else assert(Object.hasOwn(fields, id));
          break;
        case 'fill': fields.input = text; break;
        case 'press':
          if (id === 'lab-missing') return { ok: false, error: { code: 'NOT_FOUND', outcome: 'rejected',
            diagnostics: { stage: 'lookup', matches: 0 } } };
          if (id === 'settings') fields['theme-system'] = 'theme';
          if (id === 'close-settings') delete fields['theme-system'];
          if (id === 'read') fields.reads = String(Number(fields.reads) + 1);
          if (id === 'animate') fields.animation = 'done';
          if (id === 'run') {
            fields.count = String(Number(fields.count) + 1);
            fields.storage = fields.result = fields.input;
            fields.status = 'done';
            fields.detail = 'en';
            fields.probe = (profile === 'relay-module' ? 'relay:' : 'stored:') + fields.input;
          }
          break;
        case 'inspect': return { ...success, tree: { nodes: Object.entries(fields)
          .map(([key, value]) => ({ testID: prefix + key, text: value })) } };
        case 'react': return { ...success, react: { source: 'react', components: [{}] } };
        case 'network': return { ...success, network: { source: 'xhr', requests: [{ method: 'GET', state: 'done', status: 200 }] } };
        case 'diagnose': return { ...success, connection: 'connected', address: target };
        case 'profile': return { ...success, profile: { source: 'react', active: false, commits: 2, timing: true } };
        default: assert.fail(op);
      }
      return success;
    },
    async screenshot() { return { ok: true, metadata: { image: { platform: host.platform } } }; },
  };
  async function refresh(observe) {
    const [a, b] = sessions.values();
    a.fields.revision = 'v2';
    if (broken) b.fields.input = 'clobbered';
    try { await observe(); } finally { a.fields.revision = 'v1'; }
  }
  return { client, sessions, refresh };
}

for (const profile of ['relay', 'relay-module', 'expo', 'expo-plugin', 'broken']) {
  test('two-session model · ' + profile, async () => {
    const broken = profile === 'broken';
    const { client, sessions, refresh } = model(profile, broken);
    const api = new Sessions(client, 30000);
    const roots = ['A', 'B'];
    await api.attach({ platform: 'ios' }, roots);
    const result = { limits: [] };
    const operation = exercise(api, { roots, profile, out: '.', refresh }, result);
    if (broken) await assert.rejects(operation, /STATE_CHANGED/);
    else {
      await operation;
      assert.equal(result.stage, 'complete');
      assert.equal(result.readyMs.length, 3);
    }
    assert.deepEqual(await api.cleanup(), []);
    assert.equal(sessions.size, 0);
  });
}

for (const outcome of ['rejected', 'unknown']) {
  test('Relay capture retries only a rejected window handoff · ' + outcome, async () => {
    const { client, refresh } = model('relay', false);
    const capture = client.screenshot;
    let attempts = 0;
    client.screenshot = async () => ++attempts === 1
      ? { ok: false, error: { code: 'WINDOW_BUSY', outcome } } : capture();
    const api = new Sessions(client, 30000);
    const roots = ['A', 'B'];
    await api.attach({ platform: 'ios' }, roots);
    try {
      const run = exercise(api, { roots, profile: 'relay', out: '.', refresh }, { limits: [] });
      if (outcome === 'unknown') await assert.rejects(run, /WINDOW_BUSY/);
      else await run;
      assert.equal(attempts, outcome === 'rejected' ? 2 : 1);
    } finally {
      await api.cleanup();
    }
  });
}

for (const outcome of ['rejected', 'unknown']) {
  test('iOS sheet transition repeats only a rejected press · ' + outcome, async () => {
    const { client, refresh } = model('relay', false);
    const request = client.request;
    let attempts = 0;
    client.request = async input => input.op === 'press' && input.testID === 'close-settings' && ++attempts === 1
      ? { ok: false, error: { code: 'UNSUPPORTED', outcome } } : request(input);
    const api = new Sessions(client, 30000);
    const roots = ['A', 'B'];
    await api.attach({ platform: 'ios' }, roots);
    try {
      const run = exercise(api, { roots, platform: 'ios', profile: 'relay', out: '.', refresh }, { limits: [] });
      if (outcome === 'unknown') await assert.rejects(run, /UNSUPPORTED/);
      else await run;
      assert.equal(attempts, outcome === 'rejected' ? 2 : 1);
    } finally {
      await api.cleanup();
    }
  });
}
