const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { Server } = require('ws');

const frames = readFileSync(process.argv[3], 'utf8').trim().split('\n').map(JSON.parse);
const example = require('../../../examples/resources.json');
const asyncStorage = process.argv[5] === '1';
const mmkv = process.argv[6] === '1';
let header = example.upgrade['X-RNBox-Resources'];
if (!asyncStorage) header = header.replace('asyncStorage=isolated', 'asyncStorage=unsupported');
if (!mmkv) header = header.replace('mmkv=shared', 'mmkv=unsupported');
frames[0].sharedResources = example.hello.sharedResources.filter(key => key !== 'mmkv' || mmkv);
if (process.argv[4]) frames[0].buildKey = process.argv[4];
frames[0].capabilities.push('react', 'profile', 'network', 'trace', 'screenshot', 'frame', 'cancelCapture', 'diagnostics');
const runs = new Set();
let creates = 0;
const server = new Server({ port: 0, host: '127.0.0.1' });
server.on('listening', () => {
  const client = spawn(process.argv[2], [String(server.address().port)], { stdio: 'inherit' });
  client.on('exit', code => {
    server.close();
    assert.equal(code, 0);
    assert.equal(runs.size, 2);
    assert.equal(creates, 2);
    console.log('WebSocket handshake, reconnect and disconnect passed', header);
  });
});

server.on('connection', (socket, request) => {
  assert.equal(request.url, '/host');
  assert.equal(request.headers.origin, undefined);
  assert.equal(request.headers.authorization, 'Bearer ' + 'a'.repeat(64));
  assert.deepEqual(request.headersDistinct['x-rnbox-resources'], [header]);
  socket.on('error', () => socket.terminate());
  let mounted = false;
  socket.on('message', message => {
    const data = JSON.parse(message);
    function send(frame) {
      socket.send(JSON.stringify({ ...frame, request: { ...frame.request, hostRunId: data.hostRunId } }));
    }
    if (data.platform) {
      assert(data.hostRunId && !runs.has(data.hostRunId));
      runs.add(data.hostRunId);
      assert.deepEqual({ ...data, hostRunId: 'h1' }, frames[0]);
      send(frames[1]);
    } else if (data.diagnostic) {
      assert.equal(mounted, false);
      assert(runs.has(data.hostRunId));
      const { version, requestId, sessionId, generation } = frames[1].request;
      assert.deepEqual(data, { version, requestId, sessionId, generation, hostRunId: data.hostRunId,
        diagnostic: { source: 'native', stage: 'load', code: 'NATIVE_READY' } });
      mounted = true;
    } else if (data.op === 'create') {
      assert(mounted);
      assert.equal(data.ok, true);
      if (++creates === 2) socket.terminate();
      else send(frames[3]);
    }
  });
});
