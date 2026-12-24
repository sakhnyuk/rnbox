// Pass a command running WireTest with -ea and the Debug classes on the classpath.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';

const bytes = Buffer.from(JSON.stringify({ text: '😀' }));
const sockets = new WeakSet();
const responses = [
  res => res.end(bytes),
  res => res.writeHead(204).end(),
  res => res.writeHead(307, { Location: '/unexpected' }).end(),
  res => res.writeHead(503, { 'Retry-After': '0' }).end(),
  ...[409, 403, 426].map(status => res => res.writeHead(status).end()),
  res => res.destroy(), // Losing an acknowledgement must not replay the POST.
  res => res.writeHead(200, { 'Content-Encoding': 'gzip' }).end(bytes),
  res => res.writeHead(200, { 'Content-Type': 'text/plain' }).end(bytes),
  res => res.end(Buffer.from([0xff])),
  res => res.end(Buffer.alloc(1048577)),
  res => { res.write(Buffer.alloc(1048576)); res.end('x'); },
  res => res.write('{'), // A stalled body must time out before the long poll deadline.
];
const server = createServer(async (req, res) => {
  assert(!sockets.has(req.socket));
  sockets.add(req.socket);
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/__rnbox/v7');
  assert.equal(req.headers.host, '127.0.0.1:' + server.address().port);
  assert.equal(req.headers['content-length'], String(bytes.length));
  assert.equal(req.headers['content-type'], 'application/json');
  assert.equal(req.headers['x-rnbox-native'], '7');
  assert.equal(req.headers.connection, 'close');
  assert.equal(req.headers['accept-encoding'], 'identity');
  for (const key of ['origin', 'cookie', 'authorization', 'forwarded']) assert.equal(req.headers[key], undefined);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), bytes);
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Set-Cookie', 'unexpected=1');
  responses.shift()(res);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const ipv6 = createServer((req, res) => {
  assert.equal(req.headers.host, '[::1]:' + ipv6.address().port);
  req.resume();
  res.writeHead(204).end();
});
ipv6.listen(0, '::1');
await once(ipv6, 'listening');
const peer = spawn(process.argv[2], process.argv.slice(3), { stdio: ['pipe', 'inherit', 'inherit'] });
const timer = setTimeout(() => peer.kill(), 20000);
try {
  peer.stdin.end([server.address().port, ipv6.address().port, ''].join('\n'));
  assert.equal((await once(peer, 'exit'))[0], 0);
  assert.equal(responses.length, 0);
} finally {
  clearTimeout(timer);
  peer.kill();
  ipv6.close();
  ipv6.closeAllConnections();
  server.close();
  server.closeAllConnections();
}
