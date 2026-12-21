import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { operation } from '@rnbox/client';
import * as wire from '@rnbox/client/embedded';
import { hostedApp } from '../src/app/hosted.js';
import { embeddedApp } from '../src/app/embedded.js';
import { bindTarget, choose, targetId, type Target } from '../src/app/registry.js';
import { temp } from './fixture.js';
import { exampleAction, exampleResults, embeddedFixture, installationFixture } from './embedded-fixture.js';

test('selection pins complete addresses and never follows shown or a replacement', (t) => {
  const home = temp(t),
    root = temp(t);
  const first: Target = { mode: 'embedded', item: installationFixture('android', root) };
  const second: Target = {
    mode: 'hosted',
    name: 'A',
    platform: 'ios',
    address: { hostRunId: 'h', sessionId: 's', generation: 1 },
  };
  const all = [first, second];
  assert.throws(() => choose(home, root, {}, all), { code: 'AMBIGUOUS_TARGET' });
  assert.throws(() => choose(home, root, { session: 'A', targetId: 'x' }, all), { code: 'INVALID_OPTIONS' });
  const a = bindTarget(home, root, first),
    b = bindTarget(home, root, second);
  assert.equal(choose(home, root, { contextId: a }, all).target, first);
  assert.equal(choose(home, root, { contextId: b, testData: true }, all).testData, false);
  assert.throws(() => choose(home, root, { contextId: a }, [second]), { code: 'STALE_TARGET' });
  assert.throws(
    () => choose(home, root, { contextId: b }, [{ ...second, address: { ...second.address, generation: 2 } }]),
    { code: 'STALE_TARGET' },
  );
  assert.throws(() => choose(home, root, {}, [first]), { code: 'CONTEXT_REQUIRED' });
  assert.equal(choose(home, root, { contextId: a, session: 'A' }, all).target, second);
  assert.equal(choose(home, root, { targetId: targetId(first) }, all).target, first);
});

test('all strict operations and bounded results', () => {
  const data = exampleResults();
  const ref = { ...data.inspect.nodes[0]!, runtime: randomUUID() };
  const { root, element, runtime, tag } = ref;
  for (const op of operation.options) {
    const q = {
      op,
      ...(['press', 'fill', 'owners'].includes(op) && { ref: { root, element, runtime, tag, testID: 'title' } }),
      ...(op === 'fill' && { value: 'x' }),
      ...(['network', 'profile'].includes(op) && { mode: 'read' }),
    };
    assert(wire.command.safeParse(q).success);
    assert(!wire.command.safeParse({ ...q, extra: 1 }).success);
    assert(wire.reply[op].safeParse(data[op]).success);
    assert(!wire.reply[op].safeParse({ ...data[op], extra: 1 }).success);
  }
  assert(!wire.reference.safeParse({ root, element, runtime, tag: 0, testID: 'title' }).success);
});

for (const platform of ['android', 'ios'] as const)
  for (const mode of ['embedded', 'hosted'] as const) {
    test(mode + ' ' + platform + ' shares selector, actions, owners and wait', async (t) => {
      const results = exampleResults();
      const writes: string[] = [];
      const root = temp(t);
      let value = '';
      async function open() {
        if (mode === 'embedded') {
          const { listener, item, attach, ready } = await embeddedFixture(t, installationFixture(platform, root));
          const peer = await attach();
          await ready();
          peer.socket.on('message', (data) => {
            const { command: q, id } = wire.request.parse(JSON.parse(data.toString()));
            assert(q.op !== 'networkInspector');
            if (q.op === 'fill') {
              value = q.value;
              writes.push(value);
            }
            results.inspect.nodes[0]!.value = value;
            peer.reply(id, results[q.op]);
          });
          return embeddedApp(item, listener);
        }
        const address = { hostRunId: 'h', sessionId: 's', generation: 1 };
        return hostedApp(
          {
            async request(q) {
              if (q.op === 'list')
                return {
                  ok: true,
                  op: q.op,
                  pid: 1,
                  mode: 'manual',
                  window: { owner: null, pinned: false, queued: 0, active: null, uncertain: false },
                  host: {
                    version: 1,
                    hostRunId: 'h',
                    platform,
                    sharedResources: [],
                    capabilities: ['inspect', 'react', 'fill', 'press'],
                  },
                  sessions: [
                    {
                      ...address,
                      name: 'A',
                      shown: false,
                      revision: 1,
                      project: root,
                      metroPid: 1,
                      bundleUrl: '',
                      metroAlive: true,
                    },
                  ],
                };
              assert('target' in q);
              assert.deepEqual(q.target, address);
              const base = { ok: true, version: 1, ...address, requestId: randomUUID() } as const;
              if (q.op === 'inspect')
                return {
                  ...base,
                  op: q.op,
                  tree: {
                    source: 'native',
                    revision: 1,
                    nodes: [
                      {
                        elementId: 'e',
                        testID: 'title',
                        visibility: 'unknown',
                        role: 'input',
                        value,
                        ...(q.react && { react: { components: results.owners.owners[0]!.components } }),
                      },
                    ],
                  },
                };
              assert(q.op === 'press' || q.op === 'fill');
              assert('ref' in q && q.ref.revision === 1 && q.ref.elementId === 'e');
              if (q.op === 'fill') {
                value = q.text;
                writes.push(q.text);
              }
              return { ...base, op: q.op, action: exampleAction };
            },
          },
          root,
          { mode: 'hosted', address, name: 'A', platform },
          true,
        );
      }
      const app = await open();
      const q = { testID: 'title' };
      assert.equal((await app.status()).platform, platform);
      await app.press(q);
      assert.equal((await app.owners(q)).components[0]?.name, 'Editor');
      const ref = (await app.inspect()).nodes[0]!.ref;
      await app.fill(ref, 'draft');
      await app.wait({ ...q, value: 'draft' });
      assert.deepEqual(writes, ['draft']);
      await app.close();
      await assert.rejects(app.inspect(), { code: 'CLOSED' });
    });
  }

test('context access is a ceiling even for an explicit selector', (t) => {
  const home = temp(t),
    root = temp(t);
  const targets: Target[] = [
    { mode: 'embedded', item: installationFixture('ios', root) },
    { mode: 'hosted', name: 'A', platform: 'ios', address: { hostRunId: 'run', sessionId: 's', generation: 1 } },
  ];
  for (const target of targets) {
    const selectors = [{}, { targetId: targetId(target) }, ...(target.mode === 'hosted' ? [{ session: 'A' }] : [])];
    for (const permission of [undefined, false, true]) {
      const contextId = bindTarget(home, root, target, permission);
      for (const selected of selectors)
        for (const option of [undefined, false, true]) {
          const options = { contextId, ...selected, ...(option !== undefined && { testData: option }) };
          const actual = choose(home, root, options, targets);
          assert.equal(actual.target, target);
          assert.equal(actual.testData, (permission ?? target.mode === 'embedded') && option !== false);
        }
    }
  }
});

test('invalid selectors do not contact the target', async (t) => {
  const root = temp(t);
  let reads = 0;
  const app = hostedApp(
    {
      async request() {
        reads++;
        throw Error();
      },
    },
    root,
    { mode: 'hosted', platform: 'ios', name: 'A', address: { hostRunId: 'h', sessionId: 'a', generation: 1 } },
    false,
  );
  await assert.rejects(app.press({ testID: '' }), { code: 'INVALID_OPTIONS' });
  assert.equal(reads, 0);
});
