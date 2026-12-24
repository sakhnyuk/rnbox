import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { AppError, type AppStatus, type ProfileMode } from '@rnbox/client';
import { temp } from './fixture.js';
import { measure, type ProfileClient, type Scenario } from '@rnbox/performance';
import { hostedApp } from '../src/app/hosted.js';
import { embeddedApp } from '../src/app/embedded.js';
import { support } from '../src/app/client.js';
import { exampleResults, localApp } from './embedded-fixture.js';

const act: Scenario = async ({ action }) => { await action(async () => {}); };

function fake() {
  const status: AppStatus = { targetId: 'CANARY', connectionId: 'p', runtime: 'r',
    mode: 'embedded', platform: 'android', connected: true, ...support(['profile','network'], ['profile','network']) };
  let current = status;
  let recording = false;
  const modes: ProfileMode[] = [];
  const options: unknown[] = [];
  const app: ProfileClient = {
    async status() { return current; },
    async profile(mode, o) {
      modes.push(mode);
      options.push(o?.expected);
      if (o?.expected?.connectionId !== current.connectionId) throw new AppError('STALE_TARGET');
      if (mode !== 'start' && !recording) throw new AppError('NOT_FOUND');
      recording = mode !== 'stop';
      return { ...exampleResults().profile, active: recording, reason: 'CANARY' };
    },
  };
  return { app, modes, options, status, reconnect() { current = { ...status, connectionId: 'replacement' }; } };
}

test('measure preserves a rejected native action without retrying or exposing its payload', async () => {
  const f = fake();
  let attempts = 0;
  const r = await measure(f.app, { record: false }, async ({ action }) => {
    await action(async () => { attempts++; throw new AppError('NOT_ACTIONABLE'); });
  });
  assert.equal(attempts, 1);
  assert.deepEqual(r.failure, { stage: 'scenario', code: 'NOT_ACTIONABLE', outcome: 'rejected' });
  assert.equal(r.confirmed, false);
  assert(!JSON.stringify(r).includes('CANARY'));
});

test('every read, start and stop uses the original peer, including after reconnect', async () => {
  const f = fake();
  const r = await measure(f.app, { record: true }, async c => { await act(c); f.reconnect(); });
  assert.deepEqual(f.modes, ['read', 'start', 'stop']);
  assert(f.options.every(o => o === f.status));
  assert.equal(r.cleanup?.code, 'STALE_TARGET');
  assert.equal(r.complete, false);
  assert(!JSON.stringify(r).includes('CANARY'));
});

test('never stops an existing recording or retries an uncertain start or stop', async () => {
  for (const mode of ['start','stop','read']) {
    const f = fake();
    const profile = f.app.profile;
    f.app.profile = async (m,o) => {
      if (m === mode) {
        f.modes.push(m);
        throw new AppError(m === 'read' ? 'SESSION_BUSY' : 'DISCONNECTED', m === 'read' ? 'rejected' : 'unknown');
      }
      return profile(m,o);
    };
    const r = await measure(f.app, { record: true }, act);
    assert.equal(r.complete, false);
    assert.deepEqual(f.modes, mode === 'read' ? ['read'] : mode === 'start' ? ['read','start'] : ['read','start','stop']);
    assert.equal(r.actions, mode === 'stop' ? 1 : 0);
    assert.equal((r.failure ?? r.cleanup)?.outcome, mode === 'read' ? 'rejected' : 'unknown');
  }
});

test('single budget cancels late actions and releases an owned recorder', async () => {
  const f = fake();
  let writes = 0;
  let late: Scenario extends (c: infer C) => unknown ? C : never;
  const r = await measure(f.app, { record: true, timeoutMs: 50 }, async c => {
    late = c;
    await assert.rejects(measure(f.app, { record: true }, act), { code: 'BUSY' });
    await new Promise<void>(() => {});
  });
  assert.equal(r.failure?.code, 'TIMEOUT');
  await assert.rejects(late!.action(async () => { writes++; }));
  assert.equal(writes, 0);
  assert.deepEqual(f.modes, ['read','start','stop']);
  const second = await measure(f.app, { record: false }, act);
  assert(second.complete);
  assert.equal(second.profile, undefined);
  assert.deepEqual(f.modes.slice(3), ['read','read']);
});

test('errors and unobserved effects preserve stage, cannot leak data or cause replay', async () => {
  const f = fake();
  let writes = 0;
  const r = await measure(f.app, { record: true }, async c => {
    await c.action(async () => { writes++; throw new Error('CANARY'); });
  });
  assert.equal(writes, 1);
  assert.equal(r.failure?.stage, 'scenario');
  assert.equal(r.failure?.outcome, 'unknown');
  assert(!JSON.stringify(r).includes('CANARY'));
  assert.equal(r.profile?.active, false);
  const late = await measure(f.app, { record: true, windowMs: 1 }, async c => { await act(c); await sleep(5); });
  assert.equal(late.failure?.code, 'WINDOW_EXCEEDED');
  f.status.capabilities.profile = false;
  assert.equal((await measure(f.app, { record: false }, act)).failure?.code, 'UNSUPPORTED');
});

test('network keeps only new counts and distinguishes old evictions from missing requests', async () => {
  for (const lost of [0,1]) {
    const f = fake();
    let read = 0;
    f.app.network = async mode => {
      assert.equal(mode, 'read');
      const id = ++read === 1 ? 1 : 2 + lost;
      return { source: 'xhr', pendingRequests: 0, dropped: id-1,
        requests: [{ id, method:'GET', ms: 10, state:'done', actionId: 'CANARY' }] };
    };
    const r = await measure(f.app, { record: false }, act);
    assert.equal(r.xhr?.count, 1);
    assert.equal(r.xhr?.complete, !lost);
    assert.equal(r.xhr?.dropped, lost);
    assert(!JSON.stringify(r).includes('CANARY'));
  }
});

for (const mode of ['embedded','hosted'] as const) for (const platform of ['android','ios'] as const) {
  test(mode + ' ' + platform + ' reads idle before start, after stop and around controls', async t => {
    const modes: string[] = [];
    let active = false;
    function receive(m: ProfileMode) {
      modes.push(m);
      if (m !== 'start' && !active) return;
      active = m !== 'stop';
      return { source: 'react', active, timing: false, commits: 0, scanMs: 0,
        dropped: 0, omitted: 0, reason: 'CANARY', top: [] } as const;
    }
    async function open() {
      if (mode === 'embedded') {
        const local = await localApp(t, temp(t), platform, ['profile']);
        local.handle = async ({ command }) => {
          assert.equal(command.op, 'profile');
          const result = receive(command.mode);
          if (!result) throw new AppError('NOT_FOUND');
          return { ...result, samples: [], dispatches: [], dispatchDropped: 0 };
        };
        return embeddedApp(local.destination);
      }
      const address = { hostRunId: 'h', sessionId: 's', generation: 1 };
      return hostedApp({ async request(q) {
        if (q.op === 'list') return {
          ok:true, op:q.op, pid:1, mode:'manual',
          window:{ owner:null,pinned:false,queued:0,active:null,uncertain:false },
          host:{ version:1,hostRunId:'h',platform,sharedResources:[],capabilities:['profile'] },
          sessions:[{ ...address,name:'A',shown:false,revision:1,project:'/example',metroPid:1,bundleUrl:'',metroAlive:true }],
        };
        assert.equal(q.op,'profile');
        const result = receive(q.mode);
        const base = { op:q.op, version:1, requestId:randomUUID(), ...address } as const;
        if (!result) return { ...base,ok:false,error:{ code:'NOT_FOUND',reason:'inactive',outcome:'rejected' } };
        return { ...base,ok:true,profile:{ ...result, top:[] } };
      } }, '/example', { mode:'hosted', address, name:'A', platform }, false);
    }
    const app = await open();
    t.after(() => app.close());
    for (const record of [false, true, false]) {
      const r = await measure(app, { record }, act);
      assert.equal(r.complete, true, JSON.stringify(r));
      assert.equal(r.profile?.commits, record ? 0 : undefined);
      assert(!JSON.stringify(r).includes('CANARY'));
    }
    assert.deepEqual(modes, ['read','read','read','start','stop','read','read','read']);
  });
}

test('measurement rejects a replaced connection before writing and before completion', async () => {
  for (const phase of ['before','after']) for (const field of ['connectionId', 'runtime'] as const) {
    const f = fake();
    const initial = { ...f.status, bridgeVersion: 7 as const };
    let current: AppStatus = initial;
    f.app.status = async () => current;
    let writes = 0;
    const result = await measure(f.app, { record: false }, async ({ action }) => {
      const change = () => {
        current = { ...initial };
        current[field] = randomUUID();
      };
      if (phase === 'before') change();
      await action(async () => { writes++; });
      if (phase === 'after') change();
    });
    assert.equal(result.complete, false);
    assert.equal(result.failure?.code, 'STALE_TARGET');
    assert.equal(result.failure?.stage, phase === 'before' ? 'scenario' : 'verify');
    assert.equal(writes, phase === 'before' ? 0 : 1);
  }
});
