import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { Command, Result, Status } from '../src/commands.js';
import type { Visual } from '../src/visual-api.js';
import * as visual from '../src/visual/index.js';

const api: Visual = visual;
const first = { hostRunId: 'host', sessionId: 'a', generation: 1 };
const second = { ...first, sessionId: 'b' };
function status(): Status {
  return {
    ok: true, op: 'list', mode: 'managed', pid: 7,
    host: { version: 1, hostRunId: 'host', platform: 'ios', capabilities: ['inspect', 'react', 'show', 'hide'],
      sharedResources: ['network', 'token=secret'] },
    window: { owner: first, active: null, queued: 0, pinned: true, uncertain: false },
    sessions: [first, second].map((address, i) => ({
      ...address, name: i ? 'B' : 'A\x1b]52;c;bad\x07', project: '/demo/project' + i,
      metroPid: 10 + i, metroAlive: !i, shown: !i, revision: 5, route: { name: 'Home', revision: 3 },
      bundleUrl: 'https://sensitive.invalid/?token=secret',
    })),
  };
}

function terminal() {
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false, setRawMode(value: boolean) { this.isRaw = value; },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  let frame = '';
  output.on('data', data => { frame = data.toString(); });
  return {
    input, output, frame: () => frame,
    io: { input: input as unknown as NodeJS.ReadStream, output: output as unknown as NodeJS.WriteStream },
  };
}

async function open(t: TestContext, request: (c: Command) => Promise<Result>) {
  const term = terminal();
  const sent: Command[] = [];
  const done = visual.panel({ request(command) { sent.push(command); return request(command); } }, term.io);
  t.after(async () => { term.input.end(); await done; });
  const key = async (s: string) => { term.input.write(s); await setImmediate(); };
  await setImmediate();
  return { ...term, sent, key, done };
}

test('panel separates shared data and routes, filters unsafe text and only acts on the selected address', async t => {
  const state = status();
  const p = await open(t, async c => c.op === 'list' ? state : {
    ...first, version: 1, requestId: '1', ok: false, op: 'show',
    error: { code: 'WINDOW_BUSY', outcome: 'rejected', reason: 'do-not-print' },
  });
  assert.equal(p.input.isRaw, true);
  assert.match(p.frame(), /Shared resources +network/);
  assert.match(p.frame(), /Incomplete data/);
  assert.match(p.frame(), /Home @3/);
  assert.match(p.frame(), /project0/);
  assert.match(p.frame(), /PIN/);
  assert.match(p.frame(), /q quit/);
  assert.doesNotMatch(p.frame(), /secret|sensitive|\x1b\]|\x07/);
  await p.key('r');
  assert.deepEqual(p.sent, [{ op: 'list' }, { op: 'list' }]);
  await p.key('p');
  await p.key('\x1b[B');
  await p.key('\r');
  assert.match(p.frame(), /WINDOW_BUSY/);
  assert.doesNotMatch(p.frame(), /do-not-print/);
  await p.key('p');
  await p.key('h');
  await p.key('i');
  assert.match(p.frame(), /change the revision/);
  assert.equal(p.sent.filter(c => c.op === 'inspect').length, 0);
  await p.key('i');
  assert.deepEqual(p.sent.filter(c => c.op !== 'list'), [
    { op: 'unpin', target: first }, { op: 'show', target: second, switch: true },
    { op: 'show', target: second, switch: true, pin: true }, { op: 'hide', target: second },
    { op: 'inspect', target: second, react: true },
  ]);
  await p.key('q');
  await p.done;
  assert.equal(p.input.isRaw, false);
  assert.equal(p.output.listenerCount('resize'), 0);
  assert.match(p.frame(), /\x1b\[\?25h/);
});

test('generation changes and disconnects invalidate selection, including a pending inspect confirmation', async t => {
  let list = status();
  let offline = false;
  const p = await open(t, async () => {
    if (offline) throw new Error('do-not-print');
    return structuredClone(list);
  });
  await p.key('i');
  list.sessions[0]!.generation++;
  await p.key('r');
  assert.match(p.frame(), /again/);
  await p.key('\r');
  await p.key('i');
  await p.key('\x1b[B');
  await p.key('i');
  assert.ok(p.sent.every(c => c.op === 'list'));
  await p.key('\r');
  assert.deepEqual(p.sent.at(-2), { op: 'show', switch: true, target: { ...first, generation: 2 } });
  offline = true;
  await p.key('r');
  assert.match(p.frame(), /Server unavailable/);
  assert.doesNotMatch(p.frame(), /do-not-print|project/);
  offline = false;
  list = status();
  await p.key('r');
  await p.key('p');
  assert.equal(p.sent.at(-1)!.op, 'list');
  await p.key('\x03');
  await p.done;
  assert.equal(p.input.isRaw, false);
});

test('scrolls through many sessions and suppresses duplicate commands and late redraws', async t => {
  const list = status();
  list.sessions = Array.from({ length: 50 }, (_, i) => ({
    ...list.sessions[0]!, sessionId: 's' + i, name: 'session' + i,
  }));
  const pending = Promise.withResolvers<Result>();
  const p = await open(t, async c => c.op === 'list' ? list : pending.promise);
  await p.key('\x1b[A');
  assert.match(p.frame(), /session49/);
  assert.ok(p.frame().split('\n').length <= p.output.rows);
  await p.key('\r');
  await p.key('p');
  await p.key('h');
  assert.equal(p.sent.length, 2);
  await p.key('q');
  await p.done;
  pending.resolve({ ok: false, reason: 'failed' });
  await setImmediate();
  assert.equal(p.sent.length, 2);
  assert.match(p.frame(), /\x1b\[\?1049l/);
});

test('non-interactive terminals get a safe actionable failure', async () => {
  const term = terminal();
  term.output.isTTY = false;
  assert.equal(typeof api.diff, 'function');
  assert.equal(typeof api.saveScreenshot, 'function');
  await assert.rejects(visual.panel({ request: async () => status() }, term.io), { code: 'TTY_REQUIRED' });
  assert.equal(term.input.isRaw, false);
});

test('periodic updates only request the session list, including on older hosts', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const list = status();
  list.host!.capabilities = ['inspect'];
  const p = await open(t, async () => list);
  t.mock.timers.tick(2000);
  await setImmediate();
  assert.deepEqual(p.sent, [{ op: 'list' }, { op: 'list' }]);
  await p.key('i');
  await p.key('i');
  assert.deepEqual(p.sent.at(-2), { op: 'inspect', target: first });
});

test('input queued after quit cannot issue another action', async t => {
  const p = await open(t, async () => status());
  await p.key('qh');
  await p.done;
  assert.deepEqual(p.sent, [{ op: 'list' }]);
});

test('quitting aborts an outstanding panel request', async () => {
  const term = terminal();
  let active: AbortSignal | undefined;
  const done = visual.panel({ request: async (_command, signal?: AbortSignal) => {
    active = signal;
    return new Promise<Result>(() => {});
  } }, term.io);
  await setImmediate();
  term.input.write('q');
  await done;
  assert.equal(active?.aborted, true);
});
