import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { type AppNode } from '@rnbox/client';
import { request } from '@rnbox/client/embedded';
import { createTest, TestFailure } from '@rnbox/test';
import { embeddedApp } from '../src/app/embedded.js';
import { hostedApp } from '../src/app/hosted.js';
import { exampleAction, embeddedFixture, installationFixture } from './embedded-fixture.js';
import { discardDraft, exerciseDraft, missingDiscard } from './emb-e2e-draft.js';
import { temp } from './fixture.js';

type Platform = 'android' | 'ios';

function relay(bug: boolean) {
  const editor = (bug ? '// missing update\n' : '') + '  <TextInput ref={input} testID="title" />';
  const components = [
    { name: 'TextInput', source: { file: 'src/Editor.tsx', line: bug ? 2 : 1, column: 3 } },
    { name: 'Editor' },
  ];
  const writes: string[] = [];
  let open = false;
  let value = '';
  function nodes(): (Pick<AppNode, 'value'> & { testID: string })[] {
    if (!open) return [{ testID: 'create' }];
    return [{ testID: 'title', value }, ...(!bug && value ? [{ testID: 'discard' }] : [])];
  }
  function write(id: string, text?: string) {
    writes.push(id);
    assert(nodes().some(n => n.testID === id));
    if (id === 'title') {
      assert(text);
      value = text;
    } else {
      open = id === 'create';
      value = '';
    }
  }
  return { nodes, write, components, editor, writes };
}
type Relay = ReturnType<typeof relay>;

async function embedded(t: TestContext, platform: Platform, state: Relay) {
  const { listener, item, attach, ready } = await embeddedFixture(t, installationFixture(platform));
  const peer = await attach({ capabilities: ['inspect', 'owners', 'press', 'fill'] });
  await ready();
  const root = randomUUID();
  const elements = new Map(['create', 'title', 'discard'].map(id => [id, randomUUID()]));
  peer.socket.on('message', data => {
    const { command: q, id } = request.parse(JSON.parse(data.toString()));
    if (q.op === 'inspect') {
      const nodes = state.nodes().map(n => ({
        ...n, root, element: elements.get(n.testID), type: n.testID === 'title' ? 'input' : 'button', tag: 8,
      }));
      peer.reply(id, { appState: 'active', nodes });
    } else if (q.op === 'owners') {
      peer.reply(id, { commitSeq: 1, omitted: 0, owners: [{ tag: 8, components: state.components }] });
    } else {
      assert(q.op === 'fill' || q.op === 'press');
      assert.equal(q.ref.element, elements.get(q.ref.testID));
      state.write(q.ref.testID, q.op === 'fill' ? q.value : undefined);
      peer.reply(id, exampleAction);
    }
  });
  return embeddedApp(item, listener);
}

async function hosted(t: TestContext, platform: Platform, state: Relay) {
  const root = temp(t);
  const address = { hostRunId: 'h', sessionId: 's', generation: 1 };
  return hostedApp({
    async request(q) {
      if (q.op === 'list') return {
        ok: true, op: q.op, pid: 1, mode: 'manual',
        window: { owner: null, pinned: false, queued: 0, active: null, uncertain: false },
        host: { version: 1, hostRunId: 'h', platform, sharedResources: [], capabilities: ['inspect', 'react', 'fill', 'press'] },
        sessions: [{ ...address, name: 'A', shown: false, revision: 1, project: root, metroPid: 1,
          bundleUrl: '', metroAlive: true }],
      };
      assert('target' in q);
      assert.deepEqual(q.target, address);
      const base = { ok: true, version: 1, ...address, requestId: randomUUID() } as const;
      const revision = state.writes.length + 1;
      if (q.op === 'inspect') return {
        ...base, op: q.op, tree: { source: 'native', revision, nodes: state.nodes().map(n => ({
          ...n, role: n.testID === 'title' ? 'input' : 'button', elementId: n.testID, visibility: 'unknown' as const,
          ...(q.react && n.testID === 'title' && { react: { components: state.components } }),
        })) },
      };
      assert(q.op === 'press' || q.op === 'fill');
      assert('ref' in q && q.ref.revision === revision);
      state.write(q.ref.elementId, q.op === 'fill' ? q.text : undefined);
      return { ...base, op: q.op, action: exampleAction };
    },
  }, root, { mode: 'hosted', platform, address, name: 'A' }, true);
}

for (const platform of ['android', 'ios'] as const) {
  for (const open of [embedded, hosted]) {
    test(`${open.name} ${platform}: same draft assertion before and after fixture repair`, async t => {
      for (const bug of [true, false]) {
        const state = relay(bug);
        const app = await open(t, platform, state);
        t.after(() => app.close());
        const value = randomUUID();
        const run = exerciseDraft(app, value, { editor: state.editor, timeoutMs: 600 });
        if (bug) {
          await assert.rejects(run, e => {
            assert(e instanceof TestFailure && missingDiscard(e));
            assert(!JSON.stringify(e).includes(value));
            assert(e.report.runtime);
            return true;
          });
          await createTest(app).check([{ testID: 'title', value }, { testID: 'discard', absent: true }]);
        } else {
          assert((await run).confirmed);
        }
        assert.deepEqual(state.writes, ['create', 'title']);
        if (!bug) {
          await discardDraft(app);
          assert.deepEqual(state.writes, ['create', 'title', 'discard']);
        }
      }
    });
  }
}

test('wrong JSX line stops the scenario before filling', async t => {
  const state = relay(false);
  const app = await hosted(t, 'android', state);
  t.after(() => app.close());
  await assert.rejects(exerciseDraft(app, 'test', { editor: '\n' + state.editor }), /JSX location/);
  assert.deepEqual(state.writes, ['create']);
});

test('wait follows AppClient semantics for NO_ROOT and terminal errors', async t => {
  const { listener, item, attach, ready } = await embeddedFixture(t);
  const peer = await attach({ capabilities: ['inspect'] });
  await ready();
  const app = embeddedApp(item, listener);
  t.after(() => app.close());
  let attempts = 0;
  let code = 'NO_ROOT';
  const root = randomUUID(), element = randomUUID();
  peer.socket.on('message', data => {
    const { id, command } = request.parse(JSON.parse(data.toString()));
    assert.equal(command.op, 'inspect');
    if (++attempts === 2) peer.reply(id, { appState: 'active', nodes: [{ root, element, type: 'input', testID: 'q', value: '' }] });
    else peer.socket.send(JSON.stringify({ id, ok: false, code, outcome: 'rejected' }));
  });
  const q = { testID: 'q', value: '' };
  const run = createTest(app);
  await run.wait(q);
  assert.equal(attempts, 2);
  code = 'AMBIGUOUS_ROOT';
  await assert.rejects(run.wait(q), e => e instanceof TestFailure && e.report.code === code);
  assert.equal(attempts, 3);
  code = 'NO_ROOT';
  await assert.rejects(createTest(app, { timeoutMs: 160 }).wait({testID: 'q', absent: true}),
    e => e instanceof TestFailure && e.report.code === 'TIMEOUT' && e.report.conditions[0]?.match === 'unobserved');
  assert(attempts >= 4);
});

for (const op of ['press', 'fill'] as const) {
  for (const code of ['STALE_REF', 'TIMEOUT', 'DISCONNECTED'] as const) {
    test(`${op} over WS: one request on ${code}, no replay`, async t => {
      const { listener, item, attach, ready } = await embeddedFixture(t);
      const peer = await attach({ capabilities: ['inspect', op] });
      const original = await ready();
      const app = embeddedApp(item, listener);
      t.after(() => app.close());
      const root = randomUUID(), element = randomUUID();
      const tree = { appState: 'active', nodes: [{ root, element, type: 'input', testID: 'q' }] };
      let sends = 0, effects = 0;
      let late: string | undefined;
      peer.socket.on('message', data => {
        const { id, command } = request.parse(JSON.parse(data.toString()));
        if (command.op === 'inspect') return peer.reply(id, tree);
        assert.equal(command.op, op);
        sends++;
        if (code === 'STALE_REF') {
          peer.socket.send(JSON.stringify({ id, ok: false, code, outcome: 'rejected' }));
          return;
        }
        effects++;
        if (code === 'TIMEOUT') late = id;
        else peer.socket.terminate();
      });
      const closed = once(peer.socket, 'close');
      const run = createTest(app, {timeoutMs: code === 'TIMEOUT' ? 200 : 2000});
      const q = { testID: 'q' };
      await assert.rejects(op === 'press' ? run.press(q) : run.fill(q, 'test'), e =>
        e instanceof TestFailure && e.report.code === code && e.report.outcome === (code === 'STALE_REF' ? 'rejected' : 'unknown'));
      if (late) peer.reply(late, exampleAction);
      if (code === 'DISCONNECTED') {
        await closed;
        const next = await attach({ runtime: original.runtime });
        await ready(original.connectionId);
        next.socket.on('message', data => {
          const { id, command } = request.parse(JSON.parse(data.toString()));
          if (command.op !== 'inspect') sends++;
          next.reply(id, tree);
        });
        await assert.rejects(run.wait(q), e => e instanceof TestFailure && e.report.code === 'STALE_TARGET');
      }
      await app.wait(q);
      await delay(10);
      assert.equal(sends, 1);
      assert.equal(effects, code === 'STALE_REF' ? 0 : 1);
    });
  }
}
