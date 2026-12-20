import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { application, support } from '../src/app/client.js';

test('status shares the caller budget, rejects late results and releases the client', async () => {
  const budgets: number[] = [];
  const app = application({
    async status(ms) {
      budgets.push(ms);
      if (budgets.length === 1) await delay(35);
      return {
        mode: 'embedded', platform: 'android', connected: true, testData: false,
        targetId: 'target', runtime: 'current', connectionId: 'peer', ...support([], []),
      };
    },
    async run() { throw new Error('Unexpected application command'); },
    async close() {},
  });
  await assert.rejects(app.status({ timeoutMs: 0 }), { code: 'INVALID_OPTIONS' });
  assert.equal(budgets.length, 0);
  await assert.rejects(app.status({ timeoutMs: 25 }), { code: 'TIMEOUT' });
  assert(budgets[0]! > 0 && budgets[0]! <= 25);
  assert.equal((await app.status()).connected, true);
  await app.close();
});
