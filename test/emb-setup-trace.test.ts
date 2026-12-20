import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { analyzeEmbedded, planEmbedded } from '../src/embedded-setup/index.js';
import { prepare } from '../src/embedded-setup/changes.js';
import { publicPlan, readNetwork } from '../src/embedded-setup/network.js';
import { traceFixture } from './emb-contract-trace-fixture.js';
import { fixture } from './emb-setup-fixture.js';

test('explicit route grants do not add permissions or leak rules in a plan', async t => {
  const { root, file } = fixture(t);
  const project = realpathSync(root);
  const { networkInspector } = traceFixture('android').config.installation.policy;
  assert(networkInspector);
  const path = join(root, 'policy.json');
  file('policy.json', JSON.stringify(networkInspector));
  const profile = readNetwork(path);
  const plan = planEmbedded(await analyzeEmbedded({ project }), { platform: 'android', operations: ['network'], ...profile });
  assert.deepEqual(plan.adapter?.policy, { testData: false, capabilities: ['network'], networkInspector });
  assert.deepEqual(plan.adapter?.observers, ['xhr']);
  const output = publicPlan(plan);
  assert.ok('networkInspector' in output);
  assert.equal(output.networkInspector.bridgeVersion, 5);
  assert(!JSON.stringify(output).includes(networkInspector.routes[0]!.origin));
  // Version-only fixture packages lack the reviewed RN and Metro source sites.
  await assert.rejects(prepare(project, plan, 18801), { code: 'UNSUPPORTED_TRACE_INPUT' });
  for (const extensions of [[], ['transport', 'transport'], ['invalid'], null]) {
    file('policy.json', JSON.stringify({ ...networkInspector, routes: [{ ...networkInspector.routes[0], extensions }] }));
    assert.throws(() => readNetwork(path), { code: 'INVALID_NETWORK_POLICY' });
  }
});

test('a correlation grant without UI permissions installs no native trace or React hooks', async t => {
  const { root } = fixture(t);
  const project = realpathSync(root);
  const { networkInspector } = traceFixture('android', ['correlation']).hello.policy;
  const plan = planEmbedded(await analyzeEmbedded({ project }), { platform: 'android', operations: ['network'], networkInspector });
  const { changes } = await prepare(project, plan, 18801);
  assert(!changes.some(c => /build.gradle|RNBoxTrace|RNBoxPress|network-transforms|network-correlation|fiber\.cjs/.test(c.path)));
  assert(changes.find(c => c.path.endsWith('/worker.cjs'))?.after.includes('network-inspector'));
});
