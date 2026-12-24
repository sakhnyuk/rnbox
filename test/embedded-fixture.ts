import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Reply } from '@rnbox/client/embedded';
import { operation, AppError, type Operation } from '@rnbox/client';
import { discover, select } from '@rnbox/client/session-channel';
import * as wire from '@rnbox/client/session';
import { temp } from './fixture.js';

const load = createRequire(resolve('metro.cjs'));
const { withRNBox } = load('./metro.cjs');

export async function metro(t: TestContext, root = temp(t), port = 0) {
  const file = resolve('metro.cjs');
  const config = withRNBox({ projectRoot: root, transformerPath: file, transformer: { babelTransformerPath: file } });
  const server = createServer(config.server.enhanceMiddleware((_: unknown, res: ServerResponse) => res.writeHead(404).end()));
  const close = async () => {
    if (!server.listening) return;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  };
  t.after(close);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  port = address.port;
  const projectId = wire.checkout(root);
  const hello: wire.Hello = { type: 'hello', version: 7, projectId, platform: 'android', appId: 'dev.example.app',
    runtime: randomUUID(), instanceId: randomUUID(), packageVersion: wire.release, probeVersion: wire.release };

  function send(data: unknown, headers: Record<string, string> = {}, path = '/__rnbox/v7', method = 'POST') {
    const body = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data));
    return new Promise<{ status: number; message?: wire.HostMessage }>((done, fail) => {
      const req = request({ host: '127.0.0.1', port, path, method, timeout: 15000, agent: false,
        headers: { 'Content-Type': 'application/json', 'X-RNBox-Native': '7', 'Content-Length': body.length, ...headers } },
      res => {
        let text = '';
        res.on('data', chunk => text += chunk).on('error', fail).on('end', () => {
          try {
            assert.equal(res.headers['access-control-allow-origin'], undefined);
            done({ status: res.statusCode!, ...(text && { message: wire.hostMessage.parse(JSON.parse(text)) }) });
          } catch (e) { fail(e); }
        });
      });
      req.on('error', fail).on('timeout', () => req.destroy(Error('HTTP timeout'))).end(body);
    });
  }

  async function attach(identity = hello) {
    const { message } = await send(identity, { host: (identity.platform === 'ios' ? 'localhost' : '10.0.2.2') + ':' + port });
    assert(message?.type === 'connected');
    const { binding } = message;
    const base = { version: 7, binding } as const;
    const ready = { ...base, type: 'ready', capabilities: ['inspect','press'], unavailable: ['fill'],
      missing: operation.options.filter(op => !['inspect','press','fill'].includes(op)) };
    const publish = async () => assert.equal((await send(ready)).status, 204);
    const poll = () => send({ ...base, type: 'poll' });
    const disconnect = () => send({ ...base, type: 'disconnect' });
    const reply = (id: string, result: unknown) => send({ ...base, type: 'response', id, ok: true, result });
    return { binding, ready, poll, publish, disconnect, reply };
  }
  return { root, close, port, hello, send, attach, server };
}

export const exampleAction = {method:'native',handlerDelivered:'unknown',nativeConfirmed:'yes',changeObserved:'unknown'} as const;
export function exampleResults():Reply {
  const component = {name:'Editor',source:{file:'src/Editor.tsx',line:4,column:3}};
  const page = {historyId:randomUUID(),events:[],nextCursor:0,lost:0,hasMore:false};
  return {
    inspect:{appState:'active',nodes:[{root:randomUUID(),element:randomUUID(),type:'input',tag:8,testID:'title',value:''}]},
    press:exampleAction,fill:exampleAction,owners:{commitSeq:1,omitted:0,owners:[{tag:8,components:[component]}]},
    react:{source:'react',commitSeq:1,omitted:0,components:[{...component,id:1,fabricTag:8}],commits:[{seq:1,ms:5}]},
    network:{generation:1,source:'xhr',dropped:0,pendingRequests:0,requests:[]},logs:page,errors:page,
    profile:{source:'react',timing:false,reason:'Timing unavailable',commits:1,scanMs:2,dropped:0,omitted:0,
      top:[],active:false,samples:[{seq:1,ms:5}],firstSeq:1,lastSeq:1},
  };
}

// A full retained tail, with loss at both producers and no React timing.
export function profileWindow() {
  const source = {file:'src/Editor.tsx',line:42,column:7};
  return {
    ...exampleResults().profile, commits:105, firstSeq:10, lastSeq:114, dropped:5, omitted:3,
    samples:Array.from({length:100}, (_,i) => ({
      seq:15+i, ms:100+i,
      components:Array.from({length:40}, (_,j) => ({id:j+1,name:'Editor',source})),
    })),
    dispatches:Array.from({length:200}, (_,i) => ({
      ms:100+Math.floor(i/2), source, afterCommitSeq:15+Math.floor(i/2),
    })),
    dispatchDropped:4, topOmitted:0,
  };
}

type Request = Extract<wire.HostMessage, { type: 'request' }>;
export async function localApp(t: TestContext, root: string, platform: 'android' | 'ios' = 'android',
  capabilities: Operation[] = [...operation.options]) {
  const server = await metro(t, root);
  const peer = await server.attach({ ...server.hello, platform });
  const { binding } = peer;
  const ready: wire.Ready = { ...peer.ready, type: 'ready', capabilities, unavailable: [],
    missing: operation.options.filter(op => !capabilities.includes(op)),
    ...(capabilities.includes('network') && { networkSources: { xhr: 'ready', fetch: 'missing' },
      networkInspector: { fields: ['request', 'response', 'timing', 'initiator'] } }),
  };
  const publish = async () => assert.equal((await server.send(ready)).status, 204);
  await publish();
  const destination = select(await discover(root), binding.targetId);
  const results = exampleResults();
  const calls: Request['command'][] = [];
  const app = {
    ...server, ...peer, ready, publish, destination, results, calls, targetId: binding.targetId,
    async handle({ command }: Request): Promise<unknown> {
      if (command.op === 'networkInspector') throw new AppError('UNSUPPORTED');
      if (command.op === 'fill') results.inspect.nodes[0]!.value = command.value;
      if (command.op === 'profile') results.profile.active = command.mode !== 'stop';
      return results[command.op];
    },
  };
  async function loop() {
    while (server.server.listening) {
      const { message, status } = await peer.poll();
      if (status === 409) return;
      if (message?.type !== 'request') continue;
      calls.push(message.command);
      try {
        await peer.reply(message.id, await app.handle(message));
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        await server.send({ type: 'response', version: 7, binding, id: message.id, ok: false,
          code: error.code, outcome: error.outcome });
      }
    }
  }
  const running = loop().catch(error => {
    if (server.server.listening) throw error;
  });
  t.after(async () => { await server.close(); await running; });
  return app;
}
