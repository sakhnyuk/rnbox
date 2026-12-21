import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { transport } from '@rnbox/client';

function source(file: string, start: string, stop: string) {
  const text = readFileSync('experiments/embedded/ios/RNBox' + file, 'utf8');
  const a = text.indexOf(start), b = text.indexOf(stop, a);
  assert.ok(a >= 0 && b > a, file + ' production fragment');
  return text.slice(a, b);
}

test('iOS Foundation validates native permits, ticket deadlines, raw hops and URLSession projections',
  { skip: process.platform !== 'darwin' }, t => {
    const dir = mkdtempSync(join(tmpdir(), 'rnbox-trace-'));
    t.after(() => rmSync(dir, { recursive:true, force:true }));
    const functions = [
      source('Embedded.mm', 'static NSString *json(', 'static BOOL label('),
      source('Trace.inc', 'static BOOL traceNumber(', '@class RNBoxTrace'),
      source('Trace.inc', 'static BOOL sameTrace(', '#if RNBOX_PRESS'),
      source('Press.inc', 'static BOOL armPress(', 'static BOOL dispatchTicket('),
      source('Transport.inc', '@interface RNBoxAttempt', 'static BOOL traceHTTPAvailable('),
      source('Transport.inc', 'static NSUInteger pairBytes(', '// The selector'),
    ];
    const input = readFileSync('test/emb-ios-trace.mm','utf8')
      .replace('// ACTIVE', () => source('Trace.inc','- (BOOL)active {','- (void)close {'))
      .replace('// FIELDS', () => source('Trace.inc','  __weak id network;', '#endif'))
      .replace('// CLOSE', () => source('Trace.inc','- (void)close {','- (void)invalidate {'))
      .replace('// SETUP', () => source('Trace.inc','  if (http) {', '#endif'))
      .replace('// HANDLER', () => source('Transport.inc','@interface RNBoxHTTP', '@interface RNBoxTraceFactory'))
      .replace('// FUNCTIONS', () => functions.join('\n'));
    const binary = join(dir, 'vectors');
    execFileSync('/usr/bin/xcrun', ['--sdk','macosx','clang++','-std=c++20','-fobjc-arc',
      '-x','objective-c++','-','-framework','Foundation','-o',binary], {input});
    const rows = JSON.parse(execFileSync(binary, {encoding:'utf8'}));
    const wire = createRequire(import.meta.url)(resolve('src/devtools/network-trace-wire.cjs'))('ios');
    const side = {pointers:['/ok'], headers:['content-type']};
    for (const [name, section] of Object.entries(rows)) {
      assert.equal(transport.safeParse(section).success, true, name);
      assert.equal(wire.transport(section, {request:side,response:side},
        {request:{state:'ready'},response:{state:'ready'}}), true, name);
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
    assert.equal(metrics('requestClosed').requestBody, undefined);
    assert.equal(metrics('requestClosed').responseHeaders.bytes, 0);
    assert.deepEqual(Object.keys(metrics('closed')), ['dns','connect','tls','send','waitForResponse','response']);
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
    for (const k of ['missingHop','forbidden','overflow'])
      assert.deepEqual(rows[k], {state:'denied', reason:'policy', dropped:0});
    assert.doesNotMatch(JSON.stringify(rows), /example\.org|tasks\//);
  });
