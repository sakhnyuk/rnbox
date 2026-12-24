import assert from 'node:assert/strict';
import {
  cpSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { runSkills } from '../src/skills/index.js';
import { installation } from '../src/skills/installation.js';
import { catalogSchema, ids, packages, providerSchema, type SkillPackage } from '../src/skills/schema.js';
import { temp } from './fixture.js';
import { skillsFixture } from './skills-fixture.js';

const catalog = async (root: string) => {
  const r = await runSkills(['--json'], {}, root);
  assert.equal(r.code, 0);
  assert.equal(r.stderr, '');
  assert(!r.stdout.includes('CANARY'));
  return catalogSchema.parse(JSON.parse(r.stdout).result);
};

test('workspace links are local to their named packages, dist/test is outside the CLI build', async t => {
  const root = temp(t);
  const { path } = skillsFixture(t);
  cpSync(path('rnbox'), root, { recursive: true });
  mkdirSync(join(root, 'node_modules/@rnbox'), { recursive: true });
  for (const name of packages) {
    if (name === 'rnbox') continue;
    const dir = join(root, 'packages', name.slice(7));
    cpSync(path(name), dir, { recursive: true });
    symlinkSync(dir, join(root, 'node_modules', name));
  }
  const initial = await catalog(root);
  assert(initial.topics.every(t => t.state === 'available'));
  symlinkSync(root, join(root, 'dist/test'));
  assert.deepEqual(await catalog(root), initial);
  const link = join(root, 'node_modules/@rnbox/test');
  rmSync(link);
  symlinkSync(path('@rnbox/test'), link);
  assert.equal(installation(root).selected['@rnbox/test'].state, 'invalid');
  assert.equal((await catalog(root)).topics.filter(t => t.state === 'available').length, ids.length - 1);
});

test('nested packages and dependency conflicts never silently pick a different version', async t => {
  const { root, path, put } = skillsFixture(t);
  const nested = join(root, 'node_modules/@rnbox/test');
  mkdirSync(dirname(nested), { recursive: true });
  renameSync(path('@rnbox/test'), nested);
  assert.equal((await runSkills(['e2e'], {}, root)).stdout, '# e2e 1.0.0\n');
  put('@rnbox/test', '2.0.0');
  assert.equal(installation(root).selected['@rnbox/test'].state, 'conflict');
  const err = await runSkills(['e2e', '--json'], {}, root);
  assert.equal(JSON.parse(err.stdout).error.code, 'PACKAGE_CONFLICT');
  rmSync(nested, { recursive: true });
  cpSync(path('@rnbox/client'), join(path('@rnbox/test'), 'node_modules/@rnbox/client'), { recursive: true });
  assert.equal(installation(root).selected['@rnbox/test'].state, 'conflict');
  assert.equal((await runSkills(['debug'], {}, root)).code, 0);
});

test('a bad manifest, export or range cannot provide a version to updates', async t => {
  const { root, path } = skillsFixture(t);
  const file = join(path('@rnbox/test'), 'package.json');
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  for (const patch of [
    { name: '@rnbox/client' }, { version: 'not-a-version' }, { exports: { '.': '../CANARY.js' } },
    { dependencies: { '@rnbox/client': 'file:CANARY' } },
  ]) {
    writeFileSync(file, JSON.stringify({ ...pkg, ...patch }));
    assert.deepEqual(installation(root).selected['@rnbox/test'], { state: 'invalid' });
    assert.equal((await catalog(root)).topics.filter(t => t.state === 'available').length, ids.length - 1);
  }
  writeFileSync(file, '{');
  assert.equal(installation(root).selected['@rnbox/test'].state, 'invalid');
});

test('provider data is bounded, versioned and confined to declared topic owners and operations', async t => {
  const { root, path } = skillsFixture(t);
  const file = join(path('@rnbox/test'), 'skills/catalog.json');
  const data = JSON.parse(readFileSync(file, 'utf8'));
  const topic = data.topics[0];
  for (const bad of [
    { ...data, schemaVersion: 2 }, { ...data, topics: [topic, topic] },
    ...[{ id: 'debug' }, { path: '../CANARY' }, { summary: 'CANARY\n' }, { summary: 'x'.repeat(241) },
      { requires: ['wait'] }, { requires: ['inspect'], optional: ['inspect'] }, { modes: ['attach'] }]
      .map(patch => ({ ...data, topics: [{ ...topic, ...patch }] })),
  ]) {
    writeFileSync(file, JSON.stringify(bad));
    const err = await runSkills(['e2e', '--json'], {}, root);
    assert.equal(JSON.parse(err.stdout).error.code, 'SKILLS_INCOMPATIBLE');
    assert(!err.stdout.includes('CANARY'));
    assert.equal(installation(root).selected['@rnbox/test'].state, 'installed');
  }
  const cli = JSON.parse(readFileSync(join(root, 'skills/catalog.json'), 'utf8'));
  cli.topics[1] = cli.topics[0];
  assert(!providerSchema('rnbox').safeParse(cli).success);
});

test('files, intermediate directories, hard links and oversized or broken UTF-8 are rejected', async t => {
  const { root, path } = skillsFixture(t);
  const sdk = path('@rnbox/test');
  const external = temp(t);
  const canary = join(external, 'e2e.md');
  writeFileSync(canary, 'CANARY');
  const file = join(sdk, 'skills/e2e.md');
  for (const data of [Buffer.from([0xff]), Buffer.alloc(262145, 65), '  ', '\0']) {
    writeFileSync(file, data);
    assert.equal((await runSkills(['e2e'], {}, root)).code, 1);
  }
  for (const link of [symlinkSync, linkSync]) {
    rmSync(file);
    link(canary, file);
    const response = await runSkills(['e2e'], {}, root);
    assert.equal(response.code, 1);
    assert.equal(response.stdout, '');
  }
  cpSync(join(sdk, 'skills/catalog.json'), join(external, 'catalog.json'));
  rmSync(join(sdk, 'skills'), { recursive: true });
  symlinkSync(external, join(sdk, 'skills'));
  assert.equal((await runSkills(['e2e'], {}, root)).code, 1);
  symlinkSync(canary, join(sdk, 'dist/redirect.js'));
  assert.equal(installation(root).selected['@rnbox/test'].state, 'invalid');
  assert.equal((await catalog(root)).topics.filter(t => t.state === 'available').length, ids.length - 1);
});

test('the workspace ships all four descriptions and can identify each SDK build', () => {
  const { roots, selected } = installation();
  for (const name of packages) {
    assert.equal(selected[name].state, 'installed');
    providerSchema(name).parse(JSON.parse(readFileSync(join(roots.get(name)!, 'skills/catalog.json'), 'utf8')));
  }
});

test('isolated pnpm resolves only linked SDKs sharing the installed CLI client', async t => {
  const { path } = skillsFixture(t);
  const modules = join(temp(t), 'node_modules');
  const store = join(modules, '.pnpm');
  const entry = (name: SkillPackage, version = '1.0.0') =>
    join(store, name.replace('/', '+') + '@' + version, 'node_modules');
  const root = join(entry('rnbox'), 'rnbox');
  const client = join(entry('@rnbox/client'), '@rnbox/client');
  function link(target: string, file: string) {
    mkdirSync(dirname(file), { recursive: true });
    symlinkSync(relative(dirname(file), target), file);
  }
  for (const name of packages) {
    const dir = join(entry(name), name);
    cpSync(path(name), dir, { recursive: true });
    if (name === '@rnbox/client') continue;
    link(dir, join(modules, name));
    link(client, join(entry(name), '@rnbox/client'));
  }
  assert((await catalog(root)).topics.every(t => t.state === 'available'));
  const other = join(entry('@rnbox/client', '2.0.0'), '@rnbox/client');
  cpSync(client, other, { recursive: true });
  const privateLink = join(entry('@rnbox/test'), '@rnbox/client');
  rmSync(privateLink);
  link(other, privateLink);
  assert.equal(installation(root).selected['@rnbox/test'].state, 'conflict');
  rmSync(join(modules, '@rnbox/performance'));
  link(path('@rnbox/performance'), join(modules, '@rnbox/performance'));
  assert.equal(installation(root).selected['@rnbox/performance'].state, 'invalid');
  const target = join(entry('rnbox'), '@rnbox/client');
  rmSync(target);
  const redirect = join(entry('@rnbox/client', 'redirect'), '@rnbox/client');
  link(path('@rnbox/client'), redirect);
  link(redirect, target);
  assert.equal(installation(root).selected['@rnbox/client'].state, 'invalid');
});
