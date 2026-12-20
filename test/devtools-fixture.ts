import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { bridgeReplyFor, bridgeRequestSchema } from '../src/devtools-protocol.js';

const load = createRequire(join(process.cwd(), 'src/devtools/metro.cjs'));

export function fixture(options: { noHook?: boolean, noMarker?: boolean, XMLHttpRequest?: unknown } = {}) {
  let clock = 10, id = 0, ready = 0;
  let request!: (json: string) => void;
  const replies: string[] = [];
  const hook = { onCommitFiberRoot(..._args: unknown[]) {} };
  const runtime: any = {
    performance: { now: () => clock },
    setTimeout() { return 1; }, clearTimeout() {},
    XMLHttpRequest: options.XMLHttpRequest,
    __REACT_DEVTOOLS_GLOBAL_HOOK__: options.noHook ? undefined : hook,
    RN$registerCallableModule(name: string, factory: () => any) {
      assert.equal(name, 'RNBoxDevTools');
      assert.equal(ready, 0);
      request = factory().request;
    },
  };
  const install = load('./runtime.cjs');
  const bridge = {
    ready() { assert.ok(request); ready++; },
    reply(json: string) { replies.push(json); },
  };
  for (let i = 0; i < 2; i++) {
    install(runtime, load('./fiber.cjs'), load('./recorder.cjs'), load('./events.cjs'));
    if (!options.noMarker) runtime.__RNBoxDevTools.observe();
    runtime.__RNBoxDevTools.connect(bridge);
  }
  assert.equal(ready, 1);
  function send(input: object, raw = false) {
    const q = { id: String(++id), timeoutMs: 1000, ...input };
    request(JSON.stringify(q));
    assert.equal(replies.length, 1);
    const reply = JSON.parse(replies.pop()!);
    if (!raw) bridgeReplyFor(bridgeRequestSchema.parse(q)).parse(reply);
    return reply;
  }
  function read(input: object) {
    const response = send(input);
    assert.equal(response.ok, true, response.reason);
    return response.result;
  }
  return {
    api: runtime.__RNBoxDevTools, read, send, runtime, request, replies,
    tick(ms: number) { clock += ms; },
    commit(root: object) { hook.onCommitFiberRoot(1, root); },
  };
}

export function host(nativeTag: number, props: object = {}) {
  return { tag: 5, type: 'View', memoizedProps: props, stateNode: { canonical: { nativeTag } } };
}
