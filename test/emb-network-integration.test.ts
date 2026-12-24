import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { connect } from '../src/index.js';
import { cli, environment, install } from './emb-cli-fixture.js';
import { release } from '@rnbox/client/session';

const load = createRequire(import.meta.url);
const bootstrapPath = load.resolve('../../src/devtools/embedded-bootstrap.cjs');

for (const platform of ['ios', 'android'] as const) {
  test(platform + ' real dispatcher, HTTP, IPC, SDK and CLI retain pre-attach diagnostic and network data', async t => {
    const { root } = environment(t);
    const local = await install(t, root, platform);
    const { runtime, connectionId, projectId } = local.binding;
    const scope = { runtime, connectionId };
    class Request extends EventTarget {
      readyState = 0;
      status = 404;
      response = '{"shipping":"express","password":"dummy"}';
      open(_method: string, _url: string) { this.readyState = 1; }
      setRequestHeader(_name: string, _value: string) {}
      send(_body: string) { this.readyState = 4; this.dispatchEvent(new Event('loadend')); }
    }
    const global = { performance, setTimeout, clearTimeout, console: { log(..._args: unknown[]) {}, warn() {}, error() {} },
      RN$registerExceptionListener() {}, XMLHttpRequest: Request };
    delete load.cache[bootstrapPath];
    const bootstrap = load(bootstrapPath);
    bootstrap.install(global);
    const globals = global as typeof global & { __RNBoxDevTools: { networkHooks: { site: Function } } };
    globals.__RNBoxDevTools.networkHooks.site('xhr', Request);
    const configured = Promise.withResolvers<void>();
    let next = Promise.withResolvers<string>();
    let reply = Promise.withResolvers<unknown>();
    const bridge = {
      attach(data: string) {
        assert.deepEqual(JSON.parse(data), { projectId, version: 7, packageVersion: release });
        return JSON.stringify({ version: 7, packageVersion: release, runtime });
      },
      async next() {
        const value = await next.promise;
        next = Promise.withResolvers<string>();
        return value;
      },
      async ready(data: string) {
        const { scope: received, ...ready } = JSON.parse(data);
        assert.deepEqual(received, scope);
        ready.missing.push('inspect', 'press', 'fill');
        assert.equal((await local.send({ ...ready, binding: local.binding, version: 7 })).status, 204);
        configured.resolve();
      },
      reply(data: string) { reply.resolve(JSON.parse(data)); },
    };
    bootstrap.start(global, bridge, projectId);
    const xhr = new Request();
    xhr.open('POST', 'https://example.com/stock?token=dummy');
    xhr.setRequestHeader('X-Warehouse', 'North');
    xhr.setRequestHeader('Authorization', 'Bearer dummy');
    xhr.send('{"quantity":7,"sessionToken":"dummy"}');
    global.console.log('Stock loaded');
    next.resolve(JSON.stringify({ type: 'configure', platform, scope }));
    await configured.promise;
    local.handle = async ({ id, command, timeoutMs }) => {
      reply = Promise.withResolvers<unknown>();
      next.resolve(JSON.stringify({ scope, id, type: 'dispatch', command, remainingMs: timeoutMs }));
      const frame = await reply.promise as { id: string; ok: boolean; result: unknown };
      assert.equal(frame.id, id);
      assert(frame.ok);
      return frame.result;
    };
    const app = await connect({ project: root });
    assert.equal((await app.logs()).events[0]?.message, 'Stock loaded');
    const log = await app.network();
    const page = await app.networkInspector.list();
    assert.equal(page.rows.length, 1);
    const details = await app.networkInspector.get(page.rows[0]!.ref);
    assert.equal(details.status, 404);
    assert.match(JSON.stringify(details), /express/);
    assert.doesNotMatch(JSON.stringify(details), /dummy/);
    const trace = await app.networkInspector.start({ extensions: ['correlation'] });
    assert.equal(trace.id.length, 36);
    await app.networkInspector.stop(trace.id);
    await app.close();
    assert.equal(log.requests.length, 1);
    assert.deepEqual((await cli(root, ['network'])).result, log);
    assert.match(JSON.stringify(log), /express/);
    assert.match(JSON.stringify(log), /North/);
    assert.doesNotMatch(JSON.stringify(log), /dummy/);
    next.resolve(JSON.stringify({ type: 'invalidate', scope, reason: 'disconnect' }));
  });
}
