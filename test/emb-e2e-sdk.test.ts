import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';
import { AppError, type AppNode, type AppRef, type AppStatus, type Timeout } from '@rnbox/client';
import { createTest, TestFailure, type TestClient } from '@rnbox/test';
import { support } from '../src/app/client.js';
import { exampleAction, exampleResults } from './embedded-fixture.js';

const field = { testID: 'input' };
const second = { testID: 'other' };
const marker = 'PRIVATE_12345';
const input = (value = ''): AppNode => ({ ...field, value, type: 'input', ref: {} as AppRef });
const other = { ...input(), ...second, text: 'OK' };

function model() {
  const status: AppStatus = {
    connected: true, platform: 'android', mode: 'embedded',
    runtime: randomUUID(), targetId: randomUUID(), connectionId: randomUUID(),
    ...support(['inspect', 'press', 'fill'], ['inspect', 'press', 'fill']),
  };
  const state = { nodes: [input()], writes: 0, reads: 0 };
  const client: TestClient = {
    async status() { return { ...status }; },
    async inspect() { state.reads++; return { ...status, nodes: state.nodes }; },
    async waitFor(predicate, options) {
      const tree = await client.inspect(options);
      if (predicate(tree)) return tree;
      throw new AppError('TIMEOUT');
    },
    async press(ref) {
      state.writes++;
      assert.equal(ref, state.nodes[0]!.ref);
      return exampleAction;
    },
    async fill(ref) { return client.press(ref); },
  };
  return { state, status, client };
}

async function failure(call: Promise<unknown>, code: string) {
  try { await call; } catch (e) {
    assert(e instanceof TestFailure);
    assert.equal(e.report.code, code);
    assert(![String(e), inspect(e), JSON.stringify(e)].some(s => s.includes(marker)));
    return e.report;
  }
  assert.fail('Expected test failure');
}

test('fresh refs, distinct missing/duplicate matches, protected input and strict selectors', async () => {
  const { state, client } = model();
  const run = createTest(client);
  await failure(run.wait([]), 'INVALID_OPTIONS');
  await failure(run.press({testID: ' '}), 'INVALID_OPTIONS');
  assert.equal(state.reads, 0);
  assert.equal((await run.find(field)).ref, state.nodes[0]!.ref);
  state.nodes = [];
  await failure(run.find(field), 'NOT_FOUND');
  await run.check({ ...field, absent: true });
  state.nodes = [input(), input()];
  await failure(run.wait({ ...field, absent: true }), 'AMBIGUOUS');
  await failure(run.press(field), 'AMBIGUOUS');
  state.nodes = [{ ...input(marker), secure: true }];
  await failure(run.fill(field, marker), 'SECURE');
  await failure(run.wait({ ...field, value: marker }), 'SECURE');
  assert.equal(state.writes, 0);
  state.nodes = [input()];
  await run.press(field);
  state.nodes = [input()];
  await run.fill(field, marker);
  assert.equal(state.writes, 2);
  await failure(run.check({ ...field, value: marker }), 'CONDITION_FAILED');
});

test('all conditions must hold together, missing and empty values differ', async () => {
  const { client, state } = model();
  const run = createTest(client);
  const both = [{ ...field, value: '' }, { ...second, text: 'OK' }];
  state.nodes = [{ ...input(), value: undefined }, other];
  const report = await failure(run.check(both), 'CONDITION_FAILED');
  assert.equal(report.conditions[0]?.value, 'unavailable');
  assert.equal(report.conditions[1]?.satisfied, true);
  client.waitFor = async matches => {
    for (const nodes of [[input()], [other], [input(marker), other]]) {
      state.nodes = nodes;
      assert.equal(matches(await client.inspect()), false);
    }
    state.nodes = [input(), other];
    const tree = await client.inspect();
    assert(matches(tree));
    return tree;
  };
  await run.wait(both);
});

test('one decreasing budget across status, lookup, action and wait, no late writes', async () => {
  const { client, state } = model();
  const times: number[] = [];
  async function observe(o?: Timeout) {
    assert(o?.timeoutMs);
    times.push(o.timeoutMs);
    await delay(10);
  }
  const { status, inspect, press, waitFor } = client;
  const run = createTest({
    async status(o) { await observe(o); return status(o); },
    async inspect(o) { await observe(o); return inspect(o); },
    async press(q, o) { await observe(o); return press(q, o); },
    async waitFor(p, o) { await observe(o); return waitFor(p, o); },
    fill: client.fill,
  }, { timeoutMs: 1000 });
  await run.press(field);
  await run.wait(field);
  assert.equal(times.length, 4);
  assert(times.every((n, i) => n <= 1000 && (!i || n < times[i - 1]!)));
  for (const method of ['status', 'inspect'] as const) {
    const late = createTest({ ...client, [method]: async () => { await delay(30); return client[method](); } },
      { timeoutMs: 15 });
    await failure(late.fill(field, marker), 'TIMEOUT');
  }
  assert.equal(state.writes, 1);
  for (const timeoutMs of [0, -1, 1.5, NaN, 120001]) assert.throws(() => createTest(client, {timeoutMs}), AppError);
});

test('pin all three identifiers even between different calls', async () => {
  for (const key of ['connectionId', 'runtime', 'targetId'] as const) {
    const { status, client, state } = model();
    const run = createTest(client);
    await run.find(field);
    status[key] = randomUUID();
    await failure(run.wait(field), 'STALE_TARGET');
    await failure(run.fill(field, marker), 'STALE_TARGET');
    assert.equal(state.writes, 0);
  }
});

test('unsupported fields and terminal errors never retry or leak exception text', async () => {
  const { client, status, state } = model();
  status.mode = 'hosted';
  status.testData = false;
  await failure(createTest(client).wait({ ...field, text: marker }), 'UNSUPPORTED');
  assert.equal(state.reads, 0);
  for (const code of ['STALE_REF', 'BUSY', 'DISCONNECTED', 'TIMEOUT', marker]) {
    for (const op of ['press', 'fill'] as const) {
      let sends = 0;
      const unknown = ['DISCONNECTED', 'TIMEOUT'].includes(code);
      const run = createTest({ ...client, [op]: async () => {
        sends++;
        throw new AppError(code, unknown ? 'unknown' : 'rejected', [marker]);
      } });
      const report = await failure(op === 'press' ? run.press(field) : run.fill(field, marker),
        code === marker ? 'CLIENT_ERROR' : code);
      assert.equal(sends, 1);
      assert.equal(report.outcome, unknown ? 'unknown' : 'rejected');
      if (unknown) assert.match(report.hint, /state/);
    }
  }
});

test('bounded diagnostic summaries, no data on target change, no secondary failure escapes', async () => {
  const { client, status, state } = model();
  state.nodes = [input(marker)];
  const check = () => failure(createTest(client).check([{ ...field, value: marker }, { testID: marker }]), 'CONDITION_FAILED');
  assert.equal((await check()).diagnostics.logs, 'disabled');
  status.capabilities.errors = status.capabilities.logs = true;
  const page = exampleResults().logs;
  client.errors = async () => page;
  client.logs = async () => ({ ...page, lost: 3, hasMore: true, nextCursor: 1, events: [
    { seq: 1, level: 'error', at: 1, source: 'js', code: marker, dropped: 2 },
  ] });
  assert.deepEqual((await check()).diagnostics, {
    errors: { count: 0, lost: 0, dropped: 0, hasMore: false },
    logs: { count: 1, lost: 3, dropped: 2, hasMore: true },
  });
  client.errors = async () => { throw Error(marker); };
  assert.equal((await check()).diagnostics.errors, 'unavailable');
  let calls = 0;
  client.errors = client.logs = async () => { calls++; return page; };
  const read = client.inspect;
  client.inspect = async () => {
    const snapshot = await read();
    status.connectionId = randomUUID();
    return snapshot;
  };
  await check();
  assert.equal(calls, 0);
});

test('late write response never confirms the effect, no replay after timeout', async () => {
  const { client, state } = model();
  const run = createTest({ ...client, async press(q, o) {
    const result = await client.press(q, o);
    await delay(60);
    return result;
  } }, { timeoutMs: 40 });
  const report = await failure(run.press(field), 'TIMEOUT');
  assert.equal(report.outcome, 'unknown');
  assert.equal(state.writes, 1);
});

test('replacement during a diagnostic read invalidates the page', async () => {
  const { client, status } = model();
  status.bridgeVersion = 7;
  status.capabilities.errors = true;
  client.errors = async () => {
    status.connectionId = randomUUID();
    return exampleResults().errors;
  };
  const report = await failure(createTest(client).find(second), 'NOT_FOUND');
  assert.equal(report.diagnostics.errors, 'unavailable');
});
