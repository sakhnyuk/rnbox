import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runSkills } from '../src/skills/index.js';
import { catalogSchema, ids, topicSchema, type InstalledPackages } from '../src/skills/schema.js';
import { skillsFixture } from './skills-fixture.js';

test('a local catalog needs no connection and only the catalog checks updates', async t => {
  const { root, put } = skillsFixture(t);
  const calls: InstalledPackages[] = [];
  const options = { updates(installed: InstalledPackages) {
    calls.push(installed);
    return { state: 'pending', items: [] };
  } };
  const catalog = async () => {
    const r = await runSkills(['--json'], options, root);
    assert.equal(r.code, 0);
    assert.equal(r.stderr, '');
    assert.equal(r.stdout.includes('# debug'), false);
    const result = catalogSchema.parse(JSON.parse(r.stdout).result);
    assert.deepEqual(result.updates, { state: 'pending', items: [] });
    assert.deepEqual(result.topics.map(t => t.id), ids);
    assert(result.topics.every(t => t.state === 'available'));
    return result;
  };
  const first = await catalog();
  const sdk = calls[0]!['@rnbox/test'];
  assert(sdk.state === 'installed' && sdk.clientRange === '^1.0.0');
  const text = await runSkills(['debug'], options, root);
  assert.equal(text.stdout, '# debug 1.0.0\n');
  const json = await runSkills(['debug', '--json'], options, root);
  assert.equal(topicSchema.parse(JSON.parse(json.stdout).result).markdown, text.stdout);
  assert.equal((await runSkills(['--help'], options, root)).code, 0);
  assert.equal(calls.length, 1);
  put('@rnbox/test', '1.1.0');
  const second = await catalog();
  assert.deepEqual(second.cli, first.cli);
  assert.deepEqual(second.topics.filter(t => t.id !== 'e2e'), first.topics.filter(t => t.id !== 'e2e'));
  assert.notDeepEqual(second.topics[2], first.topics[2]);
  assert.equal((await runSkills(['e2e'], options, root)).stdout, '# e2e 1.1.0\n');
  put('@rnbox/test', '1.0.0');
  assert.deepEqual(await catalog(), first);
});

test('stable failures separate syntax, missing packages and missing text', async t => {
  const { root, path } = skillsFixture(t);
  rmSync(path('@rnbox/test'), { recursive: true });
  rmSync(join(path('@rnbox/performance'), 'skills/performance.md'));
  for (const [arg, code, status] of [
    ['e2e', 'PACKAGE_MISSING', 1], ['performance', 'TOPIC_UNAVAILABLE', 1],
    ['../CANARY', 'UNKNOWN_TOPIC', 2], ['https://CANARY', 'UNKNOWN_TOPIC', 2], ['--CANARY', 'SKILLS_USAGE', 2],
  ] as const) {
    const r = await runSkills([arg, '--json'], {}, root);
    assert.equal(r.code, status);
    assert.equal(r.stderr, '');
    assert(!r.stdout.includes('CANARY'));
    const err = JSON.parse(r.stdout).error;
    assert.equal(err.code, code);
    if (code === 'UNKNOWN_TOPIC') assert.deepEqual(err.allowed, ids);
  }
  const r = await runSkills(['--json'], { updates() { throw Error('CANARY'); } }, root);
  assert(!r.stdout.includes('CANARY'));
  const result = catalogSchema.parse(JSON.parse(r.stdout).result);
  assert.equal(result.topics.filter(t => t.state === 'available').length, ids.length - 2);
  assert.deepEqual(result.updates, { state: 'unknown', items: [] });
});

test('network belongs to the client and a debug-only legacy catalog stays readable', async t => {
  const { root, path } = skillsFixture(t);
  const file = join(path('@rnbox/client'), 'skills/catalog.json');
  const read = async (id: string) => JSON.parse((await runSkills([id, '--json'], {}, root)).stdout);
  assert.equal((await read('network')).result.topic.package, '@rnbox/client');
  const provider = JSON.parse(readFileSync(file, 'utf8'));
  const debug = provider.topics.find((topic: { id: string }) => topic.id === 'debug');
  writeFileSync(file, JSON.stringify({ ...provider, topics: [debug] }));
  assert.equal((await read('network')).error.code, 'SKILLS_INCOMPATIBLE');
  assert.equal((await read('debug')).result.markdown, '# debug 1.0.0\n');
  for (const id of ['debug', 'install', 'unexpected']) {
    writeFileSync(file, JSON.stringify({ ...provider, topics: [debug, { ...debug, id }] }));
    assert.equal((await read('debug')).error.code, 'SKILLS_INCOMPATIBLE');
  }
});
