import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { temp } from './fixture.js';
import { ids, owner, packages, type InstalledPackages, type SkillPackage } from '../src/skills/schema.js';

export function installedFixture(version = '1.0.0'): InstalledPackages {
  const pkg = { state: 'installed' as const, version, buildId: (version === '1.0.0' ? 'a' : 'b').repeat(64) };
  return { rnbox: { ...pkg, clientRange: '^1.0.0' }, '@rnbox/client': { ...pkg },
    '@rnbox/test': { ...pkg, clientRange: '^1.0.0' }, '@rnbox/performance': { ...pkg, clientRange: '^1.0.0' } };
}

export function skillsFixture(t: TestContext, version = '1.0.0') {
  const modules = join(temp(t), 'node_modules');
  const path = (name: SkillPackage) => join(modules, name);
  function put(name: SkillPackage, value: string) {
    const dir = path(name);
    const cli = name === 'rnbox';
    mkdirSync(join(dir, 'dist/src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name, version: value, ...(!cli && { exports: { '.': './dist/index.js' } }),
      ...(name !== '@rnbox/client' && { dependencies: { '@rnbox/client': '^1.0.0' } }),
    }));
    writeFileSync(join(dir, cli ? 'dist/src/cli.js' : 'dist/index.js'), 'throw Error("must not execute ' + value + '")');
    mkdirSync(join(dir, 'skills'), { recursive: true });
    const topics = ids.filter(id => owner[id] === name).map(id => {
      writeFileSync(join(dir, 'skills', id + '.md'), '# ' + id + ' ' + value + '\n');
      return { id, summary: 'Read ' + id, modes: ['hosted'], requires: [], optional: [] };
    });
    writeFileSync(join(dir, 'skills/catalog.json'), JSON.stringify({ schemaVersion: 1, topics }));
  }
  for (const name of packages) put(name, version);
  return { root: path('rnbox'), modules, path, put };
}
