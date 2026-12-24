import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { transport } from '@rnbox/client';

test('iOS validates native attempt identity, deadlines and URLSession projections',
  { skip: process.platform !== 'darwin' }, t => {
    const dir = mkdtempSync(join(tmpdir(), 'rnbox-trace-'));
    t.after(() => rmSync(dir, { recursive:true, force:true }));
    const binary = join(dir, 'vectors');
    execFileSync('/usr/bin/xcrun', ['--sdk','macosx','clang++','-std=c++20','-fobjc-arc',
      resolve('test/emb-ios-trace.mm'),'-framework','Foundation','-o',binary]);
    const rows = JSON.parse(execFileSync(binary, {encoding:'utf8'}));
    const wire = createRequire(import.meta.url)(resolve('src/devtools/network-trace-wire.cjs'))('ios');
    for (const [name, section] of Object.entries(rows)) {
      assert.equal(transport.safeParse(section).success, true, name);
      assert.equal(wire.transport(section), true, name);
    }
    const forged = structuredClone(rows.zero);
    forged.transactions[0].metrics.at(-1).counter = 'invented';
    for (const section of [forged, {state:'denied', reason:'policy', dropped:0}]) {
      assert.equal(transport.safeParse(section).success, false);
      assert.equal(wire.transport(section), false);
    }
    const metrics = (name: string) => Object.fromEntries(
      [...rows[name].connections, ...rows[name].transactions].flatMap(a => a.metrics.map(
        (m: { name: string }) => [m.name, m])));
    const first = metrics('zero');
    assert.equal(first.tls.reason, 'notObserved');
    assert.equal(first.dns.reason, 'notObserved');
    assert.equal(first.send.startMs, first.send.endMs);
    assert.equal(first.waitForResponse.quality, 'proxy');
    assert.equal(first.waitForResponse.endMs - first.waitForResponse.startMs, 300);
    assert.equal(first.response.endMs - first.response.startMs, 300);
    assert.equal(first.requestBody.bytes, 0);
    assert.equal(first.responseDecoded.bytes, 0);
    assert.equal(first.requestHeaders.bytes, 0);
    assert.equal(first.responseHeaders.bytes, 0);
    assert.equal(rows.jump.reason, 'clockInvalid');
    assert.equal(metrics('reversed').tls.reason, 'clockInvalid');
    assert.equal(metrics('reversed').waitForResponse.reason, 'clockInvalid');
    assert.equal(metrics('reversed').requestBody.reason, 'notObserved');
    assert.equal(metrics('broken').response.reason, 'notObserved');
    assert.equal(rows.broken.transactions[0].outcome, 'unknown');
    assert.equal(rows.reuse.connections.length, 0);
    assert.equal(rows.cache.transactions[0].cache, 'hit');
    assert.equal(metrics('cache').send.reason, 'cache');
    assert.equal(rows.redirect.transactions[1].kind, 'redirect');
    assert.equal(rows.redirect.connections[1].metrics[2].state, 'ready');
    assert.equal(rows.unprovenRetry.transactions[1].kind, 'unknown');
    assert.equal(rows.bounded.state, 'partial');
    assert.ok(rows.bounded.dropped > 0);
    for (const k of ['missingHop','mismatchedOrigin'])
      assert.deepEqual(rows[k], {state:'unavailable', reason:'ambiguous', dropped:0});
    assert.equal(rows.arbitraryPath.transactions[1].kind, 'redirect');
    assert.deepEqual(rows.overflow, {state:'unavailable', reason:'dropped', dropped:9});
    assert.doesNotMatch(JSON.stringify(rows), /example\.org|tasks\//);
  });
