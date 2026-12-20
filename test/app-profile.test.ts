import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, symlinkSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { AppError, type AppStatus, type Operation, type ProfileMode } from '@rnbox/client';
import { application, support, type Params, type Result } from '../src/app/client.js';
import { sharedProfile } from '../src/app/profile.js';
import { profilePath } from '../src/app/registry.js';
import { exampleResults } from './embedded-fixture.js';
import { temp } from './fixture.js';

function model(t: TestContext) {
  const home = temp(t), root = temp(t), target = randomUUID();
  const state: AppStatus = {
    ...support(['profile'], ['profile']), mode: 'embedded', connected: true, platform: 'android',
    targetId: target, runtime: randomUUID(), connectionId: randomUUID(), testData: false,
  };
  const calls: string[] = [];
  let change = false;
  let failure: AppError | undefined;
  function adapter() {
    return application({
      async status() {
        const snapshot = { ...state };
        if (change) state.connectionId = randomUUID();
        change = false;
        return snapshot;
      },
      async run<K extends Operation>(_status: AppStatus, op: K, options: Params) {
        assert.equal(op, 'profile');
        calls.push(options.mode!);
        if (failure) throw failure;
        return { ...exampleResults().profile, active: options.mode !== 'stop' } as Result<K>;
      },
      async close() {},
    });
  }
  return {
    calls, state, adapter, home, root, target,
    client: (context: string) => sharedProfile(adapter(), home, root, target, context),
    reconnect: () => { change = true; },
    fail: (error?: AppError) => { failure = error; },
  };
}

test('profile checks the expected connection inside the actual application operation', async t => {
  const m = model(t);
  const direct = m.adapter();
  const expected = await direct.status();
  m.state.connectionId = randomUUID();
  await assert.rejects(direct.profile('start', { expected }), { code: 'STALE_TARGET' });
  m.reconnect();
  await assert.rejects(m.client('a').profile('start'), { code: 'STALE_TARGET' });
  assert.deepEqual(m.calls, []);
  await m.client('b').profile('start');
  m.reconnect();
  await assert.rejects(m.client('b').profile('stop'), { code: 'STALE_TARGET' });
  await assert.rejects(m.client('b').profile('read'), { code: 'STALE_TARGET' });
  assert.deepEqual(m.calls, ['start']);
  await m.client('a').profile('start');
});

test('separate clients share only their own profile and never replay an uncertain command', async t => {
  const m = model(t);
  const a = m.client('a');
  m.fail(new AppError('TIMEOUT', 'unknown'));
  await assert.rejects(a.profile('start'), { outcome: 'unknown' });
  await a.close();
  m.fail();
  for (const mode of ['start', 'read', 'stop'] as ProfileMode[])
    await assert.rejects(m.client('b').profile(mode), { code: 'SESSION_BUSY' });
  assert((await m.client('a').profile('read')).active);
  await m.client('a').profile('stop');
  await assert.rejects(m.client('a').profile('stop'), { code: 'NOT_FOUND' });
  assert.deepEqual(m.calls, ['start', 'read', 'stop']);
  await m.client('b').profile('start');
  m.fail(new AppError('NOT_FOUND'));
  await assert.rejects(m.client('b').profile('read'), { code: 'NOT_FOUND' });
  m.fail();
  await m.client('a').profile('start');
});

test('competing starts serialize, unsafe profile state blocks commands', async t => {
  const m = model(t);
  const results = await Promise.allSettled(['a', 'b'].map(id => m.client(id).profile('start')));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.deepEqual(m.calls, ['start']);
  const file = profilePath(m.home, m.root, m.target);
  symlinkSync(file, file + '-journal');
  await assert.rejects(m.client('a').profile('read'), { code: 'UNSAFE_STATE' });
  chmodSync(file, 0o644);
  await assert.rejects(m.client('b').profile('stop'), { code: 'UNSAFE_STATE' });
  assert.deepEqual(m.calls, ['start']);
});
