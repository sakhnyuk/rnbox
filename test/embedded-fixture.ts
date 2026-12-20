import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import type { TestContext } from 'node:test';
import { WebSocket } from 'ws';
import * as v2 from '@rnbox/client/embedded';
import { listenEmbedded, operation, type Installation, type Hello } from '@rnbox/client';
import { request } from '@rnbox/client/protocol';

export async function embeddedFixture(t: TestContext) {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  const port = address.port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  const token = randomBytes(32).toString('hex');
  const serverToken = randomBytes(32).toString('hex');
  const app = await listenEmbedded({port, token, serverToken});
  t.after(() => app.close());

  function connect(auth = token) {
    return new WebSocket('ws://127.0.0.1:' + port + '/embedded', {
      headers: {authorization: 'Bearer ' + auth, origin: 'rnbox://embedded'},
    });
  }

  async function attach(capabilities: Hello['capabilities'] = ['inspect', 'press', 'fill', 'owners']) {
    const socket = connect();
    const [first] = await once(socket, 'message');
    assert.deepEqual(JSON.parse(first.toString()), {serverToken});
    const runtime = randomUUID();
    socket.send(JSON.stringify({version: 1, runtime, platform: 'android', capabilities}));
    return {
      runtime, socket,
      async next() {
        const [message] = await once(socket, 'message');
        return request.parse(JSON.parse(message.toString()));
      },
      reply(id: string, result: unknown) { socket.send(JSON.stringify({id, ok: true, result})); },
    };
  }
  return {app, attach, connect};
}


export function installationFixture(platform:Installation['platform']='android',projectRoot='/example'):Installation {
  return {version:1,platform,projectRoot,installationId:randomUUID(),
    policy:{testData:true,capabilities:[...operation.options]}};
}
export async function fixtureV2(t:TestContext,item=installationFixture()) {
  const server = createServer().listen(0,'127.0.0.1');
  await once(server,'listening');
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  await new Promise<void>(resolve=>server.close(()=>resolve()));
  const connection = {port:addr.port,token:randomBytes(32).toString('hex'),serverToken:randomBytes(32).toString('hex')};
  const listener = await listenEmbedded({version:2,installation:item,connection});
  t.after(()=>listener.close());
  async function attach(override:Partial<v2.HelloV2>={}) {
    const socket = new WebSocket('ws://127.0.0.1:'+connection.port+'/embedded',{
      headers:{origin:'rnbox://embedded',authorization:'Bearer '+connection.token},
    });
    const [first] = await once(socket,'message');
    assert.deepEqual(JSON.parse(first.toString()),{serverToken:connection.serverToken,version:2});
    const hello = {version:2,platform:item.platform,installationId:item.installationId,policy:item.policy,
      runtime:randomUUID(),capabilities:item.policy.capabilities,unavailable:[],...override};
    socket.send(JSON.stringify(hello));
    return {socket,hello,
      async next() {const [frame] = await once(socket,'message'); return v2.request.parse(JSON.parse(frame.toString()));},
      reply(id:string,result:unknown){socket.send(JSON.stringify({ok:true,id,result}));},
    };
  }
  async function ready(previous?:string) {
    for (let i=0;i<200;i++) {
      try {
        const peer = await listener.status(1000);
        if (peer.connectionId !== previous) return peer;
      } catch {}
      await new Promise(resolve=>setTimeout(resolve,5));
    }
    throw new Error('No peer');
  }
  return {listener,item,attach,ready,connection};
}

export const exampleAction = {method:'native',handlerDelivered:'unknown',nativeConfirmed:'yes',changeObserved:'unknown'} as const;
export function exampleResults():v2.Reply {
  const component = {name:'Editor',source:{file:'src/Editor.tsx',line:4,column:3}};
  const page = {historyId:randomUUID(),events:[],nextCursor:0,lost:0,hasMore:false};
  return {
    inspect:{appState:'active',nodes:[{root:randomUUID(),element:randomUUID(),type:'input',tag:8,testID:'title',value:''}]},
    press:exampleAction,fill:exampleAction,owners:{commitSeq:1,omitted:0,owners:[{tag:8,components:[component]}]},
    react:{source:'react',commitSeq:1,omitted:0,components:[{...component,id:1,fabricTag:8}],commits:[{seq:1,ms:5}]},
    network:{source:'xhr',dropped:0,pendingRequests:0,requests:[]},logs:page,errors:page,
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
