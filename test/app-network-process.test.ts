import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError, connect } from '../src/index.js';
import { cli, environment, install } from './emb-cli-fixture.js';
import { traceFixture } from './emb-contract-trace-fixture.js';

for (const platform of ['ios', 'android'] as const) {
  test(platform + ' CLI and SDK share startup history, references and explicit extensions across processes', async t => {
    const { root } = environment(t);
    const peer = await install(t, root, platform);
    const { result, hello } = traceFixture(platform);
    peer.ready.networkInspector = hello.networkInspector;
    await peer.publish();
    let generation = 1, traceId = '', lists = 0;
    const fallback = peer.handle;
    peer.handle = async frame => {
      const { command: q } = frame;
      if (q.op !== 'networkInspector') return fallback(frame);
      const { action } = q;
      if (q.action === 'start') {
        traceId = frame.id;
        return { action, traceId, generation, cursor: 2, dropped: 0 };
      }
      if (q.action === 'stop') return { action, generation, traceId, stopped: true };
      if (q.action === 'clear') return { action, generation: ++generation, cleared: true };
      if (q.action === 'get') {
        if (q.generation !== generation) throw new AppError('STALE_REF');
        return { ...result, sections: { timing: result.sections.timing } };
      }
      if (++lists === 1) throw new AppError('SESSION_BUSY');
      if (q.generation && q.generation !== generation) throw new AppError('STALE_CURSOR');
      return { action, generation, mode: q.mode, rows: q.after ? [] : [result.row], next: 1, through: 1,
        hasMore: false, lost: 0, evicted: 0, dropped: 0 };
    };
    const { rows, cursor } = (await cli(root, ['network', 'list'])).result;
    assert.equal(lists, 2);
    assert.equal(rows[0].method, 'PATCH');
    const app = await connect({ project: root });
    t.after(() => app.close());
    const net = app.networkInspector;
    const data = await net.get(rows[0].ref);
    assert.equal(data.sections.timing?.sendMs, 40);
    assert.deepEqual((await cli(root, ['network', 'get', rows[0].ref])).result, data);
    assert.equal((await net.waterfall()).rows.length, 1);
    const started = await cli(root, ['network', 'start', '--extensions', 'transport']);
    assert.equal(started.result.id, traceId);
    assert.deepEqual(await net.stop(traceId), { stopped: true });
    await net.clear();
    await assert.rejects(net.get(rows[0].ref), { code: 'STALE_REF' });
    await assert.rejects(net.list({ since: cursor }), { code: 'STALE_CURSOR' });
    assert.equal(peer.calls.filter(q => q.op === 'networkInspector' && q.action === 'clear').length, 1);
  });
}

test('watch streams JSON lines and SIGINT releases the reader without stopping observation', async t => {
  const { once } = await import('node:events');
  const { spawn } = await import('node:child_process');
  const { createInterface } = await import('node:readline');
  const { bin } = await import('./emb-cli-fixture.js');
  const { root } = environment(t);
  const peer = await install(t, root);
  const { result } = traceFixture('android');
  const fallback = peer.handle;
  peer.handle = async frame => {
    const q = frame.command;
    if (q.op !== 'networkInspector' || q.action !== 'list') return fallback(frame);
    const next = q.mode === 'head' ? 0 : 2;
    return { action: q.action, generation: 1, mode: q.mode, rows: next > q.after ? [result.row] : [],
      next, through: next, hasMore: false, lost: 0, evicted: 0, dropped: 0 };
  };
  const proc = spawn(process.execPath, [bin, 'network', 'watch', '--json'], { cwd: root, timeout: 8000, env: { ...process.env } });
  const done = once(proc, 'close');
  t.after(() => { if (proc.exitCode === null) proc.kill(); });
  const lines = createInterface({ input: proc.stdout });
  const [line] = await Promise.race([once(lines, 'line'), done.then(() => { throw Error('Watch exited before data'); })]);
  assert.equal(JSON.parse(line).result?.row.method, 'PATCH', line + JSON.stringify(peer.calls));
  proc.kill('SIGINT');
  assert.deepEqual(await done, [130, null]);
  assert(peer.calls.every(q => q.op === 'networkInspector' && q.action === 'list'));
  assert.equal((await cli(root, ['network'])).result.generation, 1);
});
