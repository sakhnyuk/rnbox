import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { cli, environment, install } from './emb-cli-fixture.js';
import { verification } from '../src/embedded-setup/command.js';

test('verify projects only the live Embedded identity and available features', () => {
  const live = {
    connected: true, mode: 'embedded', platform: 'ios', targetId: randomUUID(), runtime: randomUUID(),
    connectionId: randomUUID(), testData: false,
    capabilities: { inspect: true, press: false, fill: false, owners: false, react: false, profile: false,
      network: false, logs: false, errors: false }, limitations: { press: 'unavailable' },
  } as const;
  const result = verification(live, live.targetId);
  assert(result.ready);
  assert.equal(result.status?.targetId, live.targetId);
  assert.equal(result.status?.limitations.press, 'unavailable');
  assert(!JSON.stringify(result).includes('testData'));
  assert(!verification({ ...live, capabilities: { ...live.capabilities, inspect: false } }).ready);
  assert.equal(verification(live, randomUUID()).code, 'STALE_TARGET');
  assert.equal(verification({ ...live, mode: 'hosted' }).code, 'NO_TARGET');
  assert.equal(verification({ ...live, connected: false }).code, 'DISCONNECTED');
  const targets = [randomUUID(), randomUUID()];
  const ambiguous = verification({ connected: false, code: 'AMBIGUOUS_TARGET', targets, hint: 'Select a target.' });
  assert(!ambiguous.ready);
  assert.deepEqual(ambiguous.targets, targets);
});

test('verify discovers targets through Metro without changing the app or dispatching actions', async t => {
  const { root } = environment(t);
  const run = (target?: string, exit = 0) =>
    cli(root, ['embedded', 'verify', ...(target ? ['--target', target] : [])], exit);
  assert.equal((await run(undefined, 1)).code, 'NO_TARGET');
  const first = await install(t, root);
  const { status } = await run();
  assert.equal(status.targetId, first.targetId);
  assert.equal(status.bridgeVersion, 7);
  assert.equal(status.networkSources.xhr, 'ready');
  assert(status.networkInspector.fields.includes('initiator'));
  const second = await first.attach({ ...first.hello, instanceId: randomUUID(), runtime: randomUUID() });
  await second.publish();
  const ambiguous = await run(undefined, 1);
  assert.equal(ambiguous.code, 'AMBIGUOUS_TARGET');
  assert.equal(ambiguous.choices.length, 2);
  assert.equal((await run(second.binding.targetId)).status.targetId, second.binding.targetId);
  await second.disconnect();
  assert.equal((await run(second.binding.targetId, 1)).code, 'STALE_TARGET');
  assert.equal((await run()).status.targetId, first.targetId);
  assert.deepEqual(first.calls, []);
});
