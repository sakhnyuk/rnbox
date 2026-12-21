import { DiagnosticError } from '../src/build/diagnostics.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { androidAdapter } from '../src/build/android.js';
import { cacheEntries, cacheRoot, cached } from '../src/build/cache.js';
import { connect } from '../src/build/service.js';
import type { Context } from '../src/build/types.js';
import { Client } from '../src/client.js';
import { socketPath } from '../src/socket.js';
import { fixtureProject } from './build-fixture.js';
import { temp } from './fixture.js';

async function peer(link: string, hello: object) {
  const params = new URL(link).searchParams;
  const ws = new WebSocket('ws://127.0.0.1:' + params.get('port') + '/host', {
    headers: { authorization: 'Bearer ' + params.get('token') },
  });
  await once(ws, 'open');
  ws.send(JSON.stringify({ version: 1, capabilities: ['create'], sharedResources: [], ...hello }));
  return ws;
}

test('managed start pins the selected host across reconnects and daemon protects the artifact', async t => {
  const home = temp(t);
  const root = cacheRoot(home);
  const client = new Client(home);
  const ctx: Context = { project: fixtureProject(home, 'android', 'plain'), env: {}, templateDir: home, run: async () => { throw Error(); } };
  const report = await cached(root, { platform: 'android', modules: '{}' }, async (_, out) => {
    writeFileSync(join(out, 'test.apk'), 'test');
    return { appId: 'local.rnbox.host', relativePath: 'test.apk' };
  }, async report => report);
  let url = '';
  const device = randomUUID();
  t.after(async () => {
    if (existsSync(socketPath(home))) await client.request({ op: 'stop' });
  });
  const hello = { hostRunId: 'connected', platform: 'android', buildKey: report.key };
  await assert.rejects(connect(client, androidAdapter, { ...ctx, host: 'injected' }, root, device, report),
    error => error instanceof DiagnosticError && error.issue.code === 'INSTALL_FAILED');
  assert.equal(existsSync(socketPath(home)), false);
  const result = await connect(client, {
    ...androidAdapter, async installAndConnect({ connectUrl }) {
      url = connectUrl;
      await peer(url, hello);
    },
  }, ctx, root, device, report);
  assert.equal(result.hostRunId, 'connected');
  assert.ok(!JSON.stringify(result).includes(new URL(url).searchParams.get('token')!));
  assert.equal((await cacheEntries(root, true))[0]?.status, 'active');
  for (const wrong of [{ platform: 'ios' }, { buildKey: 'e'.repeat(64) }, { buildKey: undefined }, { platform: undefined }]) {
    const ws = await peer(url, { ...hello, hostRunId: randomUUID(), ...wrong });
    await once(ws, 'close');
    const status = await client.request({ op: 'list' });
    assert.ok(status.ok && status.op === 'list' && status.host?.hostRunId === 'connected');
  }
  const second = new Client(temp(t));
  await assert.rejects(second.start({ root, platform: 'android', device, key: report.key }), /on this device/);
  await client.request({ op: 'stop' });
  assert.equal((await cacheEntries(root, true))[0]?.status, 'removed');

  await assert.rejects(connect(client, {
    ...androidAdapter, async installAndConnect({ connectUrl }) {
      url = connectUrl;
      throw Error('launch arbitrary-secret ' + connectUrl + ' ' + new URL(connectUrl).searchParams.get('token'));
    },
  }, ctx, root, device, report), error => {
    assert.ok(error instanceof DiagnosticError);
    assert.equal(error.issue.code, 'INSTALL_FAILED');
    const output = String(error) + JSON.stringify(error);
    for (const secret of [url, new URL(url).searchParams.get('token')!, 'arbitrary-secret', 'rnbox://']) {
      assert.ok(!output.includes(secret));
    }
    return true;
  });

  assert.equal(existsSync(socketPath(home)), false);
  await client.start({ root, platform: 'android', device, key: report.key });
  await client.request({ op: 'stop' });
});

test('device ownership survives TMPDIR changes and a failed socket bind releases its device', async t => {
  const home = temp(t);
  const first = new Client(home);
  const second = new Client(temp(t));
  const managed = { root: cacheRoot(home), platform: 'android' as const, device: randomUUID(), key: 'b'.repeat(64) };
  await first.start();
  try {
    await assert.rejects(first.start(managed), /EADDRINUSE/);
    await second.start(managed);
  } finally {
    await first.request({ op: 'stop' });
  }
  const old = process.env.TMPDIR;
  try {
    process.env.TMPDIR = temp(t);
    await assert.rejects(first.start(managed), /on this device/);
  } finally {
    if (old === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = old;
    await second.request({ op: 'stop' });
    if (existsSync(socketPath(home))) await first.request({ op: 'stop' });
  }
});

test('generated and manually connected injected hosts preserve mode on reconnect', async t => {
  const home = temp(t);
  const root = cacheRoot(home);
  const client = new Client(home);
  const { key } = await cached(root, { platform: 'android', host: 'injected', modules: '{}' }, async (_, out) => {
    writeFileSync(join(out, 'test.apk'), 'test');
    return { appId: 'local.rnbox.injected', relativePath: 'test.apk' };
  }, async report => report);
  for (const mode of ['manual', 'managed'] as const) {
    const { connectUrl } = await client.start(mode === 'manual' ? undefined :
      { root, key, platform: 'android', device: randomUUID(), hostMode: 'injected' });
    try {
      for (let i = 0; i < 2; i++) {
        const hostRunId = randomUUID();
        const ws = await peer(connectUrl, { hostRunId, platform: 'android', buildKey: key });
        const status = await client.request({ op: 'list' });
        assert.ok(status.ok && status.op === 'list');
        assert.equal(status.mode, mode);
        assert.equal(status.hostMode, 'injected');
        assert.equal(status.host?.hostRunId, hostRunId);
        assert.equal((await cacheEntries(root, false))[0]?.status, 'active');
        ws.close();
        await once(ws, 'close');
      }
    } finally { await client.request({ op: 'stop' }); }
  }
});
