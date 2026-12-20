import assert from 'node:assert/strict';
import { test } from 'node:test';
import { realpathSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { analyzeEmbedded, planEmbedded } from '../src/embedded-setup/index.js';
import { prepare, subtract } from '../src/embedded-setup/changes.js';
import { fixture } from './emb-setup-fixture.js';

test('exact plan uses real Android and JS generators and reversible additions without disclosing credentials', async t => {
  const { root, file, read, application } = fixture(t);
  const project = realpathSync(root);
  const plan = planEmbedded(await analyzeEmbedded({ project }), { platform: 'android', operations: ['owners', 'fill'] });
  const dry = await prepare(project, plan, 18765);
  const installation = { version: 1, projectRoot: project, installationId: randomUUID(), platform: 'android',
    policy: plan.adapter!.policy } as const;
  const token = () => randomBytes(32).toString('hex');
  const connection = { port: 18765, token: token(), serverToken: token() };
  const real = await prepare(project, plan, 18765, undefined, { version: 2, installation, connection });
  assert.equal(dry.digest, real.digest);
  for (const secret of [connection.token, connection.serverToken]) assert(!JSON.stringify(real.files).includes(secret));
  for (const [i, item] of real.files.entries()) {
    const change = real.changes[i]!;
    if (change.before !== null) assert.equal(subtract(change.after, item), read(change.path));
  }
  file(application, read(application) + '\n// unrelated\n');
  assert.notEqual((await prepare(project, plan, 18765)).digest, dry.digest);
});
