import {
  action, AppError, condition, selector, selectNode,
  type AppAction, type AppNode, type AppSnapshot, type AppStatus, type Condition, type Selector, type Timeout,
} from '@rnbox/client';
import { diagnostics, safeError, safeRuntime, TestFailure, verify,
  type Observation, type Stage, type TestClient } from './report.js';

export { TestFailure, type TestClient, type TestReport, type Observation, type Stage } from './report.js';

type Query = Condition | readonly Condition[];

function parse(stage: Stage, query: Query) {
  const checking = stage === 'wait' || stage === 'check';
  const list = checking && Array.isArray(query) ? query : [query];
  if (!list.length) throw new AppError('INVALID_OPTIONS');
  return Array.from(list, (item): Condition => {
    const parsed = (checking ? condition : selector).safeParse(item);
    if (!parsed.success) throw new AppError('INVALID_OPTIONS');
    return parsed.data;
  });
}

function pending(q: Condition): Observation {
  return {
    expected: q.absent ? 'absent' : 'present', match: 'unobserved', satisfied: false,
    ...(q.value !== undefined && { value: 'unavailable' }),
    ...(q.text !== undefined && { text: 'unavailable' }),
  };
}

function observe(tree: AppSnapshot, q: Condition, result: Observation) {
  let node: AppNode;
  try {
    node = selectNode(tree, q.testID);
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    if (e.code === 'AMBIGUOUS') result.match = 'multiple';
    if (e.code !== 'NOT_FOUND') throw e;
    result.match = 'none';
    result.satisfied = !!q.absent;
    return;
  }
  result.match = 'one';
  result.satisfied = !q.absent && !(node.secure && (q.value !== undefined || q.text !== undefined));
  for (const field of ['value', 'text'] as const) {
    if (q[field] === undefined) continue;
    if (node.secure) throw new AppError('SECURE');
    result[field] = node[field] === undefined ? 'unavailable' : node[field] === q[field] ? 'equal' : 'different';
    if (result[field] !== 'equal') result.satisfied = false;
  }
  return node;
}

// One instance per scenario. The caller owns the connection and any cleanup.
export function createTest(client: TestClient, { timeoutMs = 10000 }: Timeout = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new AppError('INVALID_OPTIONS');
  const start = performance.now();
  let origin: AppStatus | undefined;
  let lastAction: AppAction | undefined;
  let busy = false;

  function budget(afterWrite = false) {
    const left = Math.ceil(timeoutMs - (performance.now() - start));
    if (left <= 0) throw new AppError('TIMEOUT', afterWrite ? 'unknown' : 'rejected');
    return { timeoutMs: left };
  }

  async function step<T>(stage: Stage, query: Query,
    run: (read: () => Promise<AppNode>, matches: (tree: AppSnapshot) => boolean) => Promise<T>) {
    if (busy) throw new AppError('BUSY');
    busy = true;
    let observations: Observation[] = [];
    let writing = false;
    try {
      const queries = parse(stage, query);
      observations = queries.map(pending);
      origin ??= await client.status(budget());
      if (!origin.connected) throw new AppError('DISCONNECTED');
      if (origin.mode === 'hosted' && !origin.testData && queries.some(q => q.text !== undefined || q.value !== undefined))
        throw new AppError('UNSUPPORTED');
      function evaluate(tree: AppSnapshot) {
        verify(origin!, tree);
        budget();
        observations = queries.map(pending);
        return queries.map((q, i) => observe(tree, q, observations[i]!));
      }
      async function read() {
        const [node] = evaluate(await client.inspect(budget()));
        if (!node) throw new AppError('NOT_FOUND');
        if (stage !== 'find' && node.secure) throw new AppError('SECURE');
        writing = stage === 'press' || stage === 'fill';
        return node;
      }
      const result = await run(read, tree => {
        evaluate(tree);
        return observations.every(o => o.satisfied);
      });
      budget(writing);
      return result;
    } catch (error) {
      const { code, outcome, hint } = safeError(error, writing);
      const skip = outcome === 'unknown' || ['STALE_TARGET', 'DISCONNECTED', 'CLOSED', 'TIMEOUT', 'BUSY'].includes(code);
      const context = await diagnostics(client, origin, budget, skip);
      throw new TestFailure({
        stage, code, outcome, hint, elapsedMs: performance.now() - start, ...safeRuntime(origin?.runtime),
        conditions: observations, ...(lastAction && { lastAction: { ...lastAction } }), diagnostics: context,
      });
    } finally {
      busy = false;
    }
  }

  function write(stage: 'press' | 'fill', q: Selector, value?: string) {
    return step(stage, q, async read => {
      if (stage === 'fill' && (typeof value !== 'string' || value.length > 2048))
        throw new AppError('INVALID_OPTIONS');
      const { ref } = await read();
      const result = stage === 'press' ? await client.press(ref, budget()) : await client.fill(ref, value!, budget());
      lastAction = action.parse(result);
      return { ...lastAction };
    });
  }

  return {
    find: (q: Selector) => step('find', q, read => read()),
    press: (q: Selector) => write('press', q),
    fill: (q: Selector, value: string) => write('fill', q, value),
    owners: (q: Selector) => step('owners', q, async read => {
      if (!client.owners) throw new AppError('UNSUPPORTED');
      return client.owners((await read()).ref, budget());
    }),
    wait: (q: Query) => step('wait', q, (_, matches) => client.waitFor(matches, budget())),
    check: (q: Query) => step('check', q, async (_, matches) => {
      const tree = await client.inspect(budget());
      if (!matches(tree)) throw new AppError('CONDITION_FAILED');
      return tree;
    }),
  };
}
