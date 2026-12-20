import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { networkLimits, jsonPointer } from '@rnbox/client';
import { policyVectors, routeVectors, relayPolicy } from './emb-contract-network-fixture.js';

const policy = createRequire(import.meta.url)(resolve('src/devtools/network-policy.cjs'))();
for (const platform of ['ios', 'android'] as const) {
  test('Hermes profile and redirect vectors match the contract on ' + platform, () => {
    for (const v of policyVectors(platform)) assert.equal(!!policy.compile(v.policy), v.allowed);
    for (const v of routeVectors(platform)) {
      const rules = policy.compile(v.policy);
      const initial = rules && policy.route(rules, v.method, v.url);
      assert.equal(!!initial && initial.rule === policy.route(rules, v.method, v.finalUrl)?.rule, v.allowed);
    }
    const input = relayPolicy(platform);
    const r = input.routes[0]!;
    const compile = (extra: object) => policy.compile({...input, routes: [{...r, ...extra}]});
    for (const origin of ['https://10.1', 'http://x:80', 'https://x:443', 'http://a:01', 'http://-host',
      'http://x:65536','http://012.0.0.1','https://x.0xff']) assert.equal(compile({origin}), undefined);
    for (const methods of [['GET','GET'], ['OTHER'], ['TRACE'], []]) assert.equal(compile({methods}), undefined);
    assert.equal(compile({path: '/' + 'x'.repeat(129)}), undefined);
    assert.equal(compile({path: '/abc'.repeat(33)}), undefined);
    const root = compile({path: '/'});
    assert.ok(policy.route(root, 'PATCH', r.origin + '/'));
    assert.ok(policy.route(root, 'PATCH', r.origin));
    assert.equal(policy.route(root, 'OTHER', r.origin), undefined);
    assert.equal(policy.route(compile({path: '/:v'}), 'PATCH', r.origin + '/' + 'x'.repeat(129)), undefined);
    assert.equal(policy.route(compile({path: '/:a/:b/:c/:d'}), 'PATCH', r.origin + ('/' + 'x'.repeat(128)).repeat(4)), undefined);
  });
}

test('Hermes pointers, depth, members and string bytes have finite limits', () => {
  for (const path of ['/a~1b/~0', '/a'.repeat(16), '/a'.repeat(17), '/', '/a//b', '/user name', '/x~2',
    '/PRIVATE-key', '/accessKey', '/bearer', '/csrf', '/xsrf', '/signature', '/passphrase', '/pin', '/pwd',
    '/key', '/jwt', '/SID', '/a/' + 'x'.repeat(65)]) {
    assert.equal(!!policy.pointer(path), jsonPointer.safeParse(path).success, path);
  }
  const text = 'я'.repeat(networkLimits.stringBytes / 2);
  assert.deepEqual(policy.project(JSON.stringify({x: text}), ['/x']), [['/x', text]]);
  assert.equal(policy.project(JSON.stringify({x: text + 'я'}), ['/x']), undefined);
  const deep = (n: number) => '['.repeat(n) + '0' + ']'.repeat(n);
  assert.deepEqual(policy.project(deep(16), ['/0'.repeat(16)]), [['/0'.repeat(16), 0]]);
  assert.equal(policy.project(deep(17), ['/0']), undefined);
  assert.equal(policy.project(JSON.stringify(Array(1025).fill(0)), ['/0']), undefined);
});
