import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { probeReady, release } from '@rnbox/client/session';
import { traceFixture } from './emb-contract-trace-fixture.js';

const { startDispatcher } = createRequire(import.meta.url)('../../src/devtools/dispatcher.cjs');

for (const platform of ['ios','android'] as const) {
  test(platform + ' dispatcher pins scope, cancels stale work and matches one stock completion and press', async () => {
    const { hello, start, traceId, open, confirm, complete, press } = traceFixture(platform);
    const { projectId, runtime, connectionId } = hello.binding;
    const scope = { runtime, connectionId };
    let receive = Promise.withResolvers<string>();
    let change!: () => void;
    const out: any[] = [], frames: unknown[] = [], completions: unknown[] = [];
    const slow = Promise.withResolvers<unknown>();
    let signal!: AbortSignal, send!: (frame: unknown) => Promise<void>;
    const ready = { capabilities: ['react','network'], missing: ['owners','profile','logs','errors'],
      unavailable: [], networkSources: hello.networkSources, networkInspector: hello.networkInspector };
    const stop = startDispatcher({
      async attach(value: string) {
        assert.deepEqual(JSON.parse(value), { version: 7, packageVersion: release, projectId });
        return JSON.stringify({ runtime, version: 7, packageVersion: release });
      },
      async next(id: string) {
        assert.equal(id, runtime);
        const data = await receive.promise;
        receive = Promise.withResolvers<string>();
        return data;
      },
      ready(value: string) { out.push(probeReady.parse(JSON.parse(value))); },
      reply(value: string) { out.push(JSON.parse(value)); },
      transport(value: string) { frames.push(JSON.parse(value)); },
    }, {
      configure(_: unknown, notify: () => void, transport: typeof send) { change = notify; send = transport; },
      ready: () => ready,
      dispatch(command: typeof start, context: { signal: AbortSignal; id: string }) {
        if (command.op === 'networkInspector') return { action: 'start', traceId: context.id, generation: 1, cursor: 0, dropped: 0 };
        signal = context.signal;
        return slow.promise;
      },
      disconnect() {},
      transportComplete(e: unknown) { completions.push(e); },
      preparePress() { return { armed: true }; },
      settlePress() { return { delivered: true }; },
    }, projectId);
    async function event(frame: object) { receive.resolve(JSON.stringify({ scope, ...frame })); await tick(); }
    await event({ type: 'configure', platform });
    assert.equal(out.shift().type, 'ready');
    const dispatch = { type: 'dispatch', id: randomUUID(), remainingMs: 1200, command: { op: 'react' } };
    await event(dispatch);
    await event({ type: 'cancel', id: dispatch.id, scope: { runtime, connectionId: randomUUID() } });
    assert(!signal.aborted);
    await event({ type: 'cancel', id: dispatch.id });
    assert(signal.aborted);
    slow.resolve({});
    await tick();
    assert.equal(out.length, 0);
    await event({ ...dispatch, id: traceId, command: start });
    assert.equal(out.shift().result.traceId, traceId);
    const opening = send({ type: 'open', scope, data: open });
    assert.equal(frames.length, 1);
    await opening;
    await send({ type: 'confirm', scope, data: confirm });
    change();
    await tick();
    assert.equal(out.shift().type, 'ready');
    await event({ type: 'transportComplete', data: { ...complete, rid: 99 } });
    assert.equal(completions.length, 0);
    await event({ type: 'transportComplete', data: complete });
    await event({ type: 'transportComplete', data: complete });
    assert.equal(completions.length, 1);
    await assert.rejects(send({ type: 'open', scope, data: open }));
    const id = randomUUID();
    await event({ type: 'preparePress', id, ticket: press.ticket, tag: 1, remainingMs: 1000 });
    assert.equal(out.shift().result.armed, true);
    await event({ type: 'settlePress', id, nonce: randomUUID(), nativeConfirmed: true });
    assert.equal(out.length, 0);
    await event({ type: 'settlePress', id, nonce: press.ticket.nonce, nativeConfirmed: false });
    assert.equal(out.shift().result.delivered, false);
    await event({ type: 'invalidate', reason: 'disconnect' });
    await event(dispatch);
    assert.equal(out.length, 0);
    stop();
  });
}
