import assert from 'node:assert/strict';
import { createServer, type Socket } from 'node:net';
import type { TestContext } from 'node:test';

export async function mockAdb(t: TestContext, respond: (request: string, socket: Socket) => void) {
  const server = createServer(socket => {
    let input = '';
    socket.on('data', data => {
      input += data.toString();
      if (input.length < 4) return;
      const length = parseInt(input.slice(0, 4), 16);
      if (input.length < length + 4) return;
      const body = input.slice(4, length + 4);
      input = input.slice(length + 4);
      respond(body, socket);
    });
  });
  t.after(() => { server.close(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}
