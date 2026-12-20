import { once } from 'node:events';
import { createServer } from 'node:http';
import { check } from '../sessions.mjs';

// No global jar or server-side account. On each cache miss we return a new
// number. Only a cached response can repeat the number of another session.
export async function origin(nonce, port = 0) {
  check(/^[a-f0-9]{16}$/.test(nonce), 'INVALID_NONCE');
  const path = '/' + nonce;
  const cookie = 'lab' + nonce;
  const counters = { hits: 0, reads: 0 };
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'GET' && req.url === path + '/cache') {
      res.setHeader('Cache-Control', 'public, max-age=600');
      return res.end('v' + ++counters.hits);
    }
    if (req.method === 'GET' && req.url.startsWith(path + '/jar/')) {
      const action = req.url.slice((path + '/jar/').length);
      const valid = /^v[1-9]\d{0,8}$/;
      if (action === 'read') {
        counters.reads++;
        const match = req.headers.cookie?.split(/;\s*/).find(item => item.startsWith(cookie + '='));
        const value = match?.slice(cookie.length + 1);
        return res.end(!match ? 'empty' : valid.test(value) ? value : 'unexpected');
      }
      if (valid.test(action) || action === 'clear') {
        const age = action === 'clear' ? 0 : 1800;
        res.setHeader('Set-Cookie', cookie + '=' + action + '; Path=' + path + '/jar/; Max-Age=' + age + '; HttpOnly');
        return res.end('ok');
      }
    }
    res.writeHead(404).end();
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return { port: server.address().port, counters, close() {
    server.close();
    server.closeAllConnections();
  } };
}
