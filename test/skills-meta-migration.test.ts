import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { hash, skill, sourceRoot } from '../src/embedded-setup/changes.js';
import { params, setup } from './skills-meta-fixture.js';

// Supply the rendered v1 template to both plan and apply, including its digest.
const legacy = readFileSync(join(sourceRoot, 'src/embedded-setup/legacy-skill-v1.txt'), 'utf8')
  .replace('{{platform}}', 'android').replace('{{capabilities}}', 'inspect').replace('{{testData}}', 'false');
const render = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
  const original = fs.readFileSync;
  fs.readFileSync = (path, ...args) => String(path).endsWith('/src/embedded-setup/SKILL.md')
    ? ${JSON.stringify(legacy)} : original(path, ...args);
  syncBuiltinESMExports();`;

test('migrate v1, preserve the original apply and registration, restore v1 and remove', t => {
  const { meta, embedded, readJournal, read, path, file } = setup(t);
  const args = ['apply', ...params, '--plan', embedded(['plan', ...params], 0, render).digest];
  const { targetId } = embedded(args, 0, render);
  const original = readJournal();
  assert.equal(read(skill), legacy);
  assert.equal(meta(['remove'], 1).code, 'META_OWNED');
  const plan = meta(['plan']);
  assert.equal(plan.owner, 'embedded');
  assert.equal(plan.action, 'migrate');
  assert.equal(read(skill), legacy);
  const migrate = ['apply', '--plan', plan.digest];
  file(skill, legacy + 'user');
  assert.equal(meta(migrate, 1).code, 'SETUP_CONFLICT');
  assert.equal(read(skill), legacy + 'user');
  assert.deepEqual(readJournal(), original);
  file(skill, legacy);
  assert.equal(meta(migrate).changed, true);
  const expected = structuredClone(original);
  expected.files.find((item: { path: string }) => item.path === skill).after = hash(read(skill));
  assert.deepEqual(readJournal(), expected);
  const mtime = statSync(path).mtimeMs;
  assert.equal(meta(migrate).changed, false);
  assert.equal(embedded(args).changed, false);
  assert.equal(statSync(path).mtimeMs, mtime);
  assert.equal(embedded(['verify', '--target', targetId], 1).code, 'NO_LISTENER');
  const rollback = meta(['plan', '--legacy']);
  assert.equal(rollback.action, 'restore');
  meta(['apply', '--legacy', '--plan', rollback.digest]);
  assert.equal(read(skill), legacy);
  assert.deepEqual(readJournal(), original);
  assert(embedded(['remove', '--target', targetId]).removed);
  assert(!existsSync(path));
});

test('standalone install is explicit, idempotent and removable', t => {
  const { meta, path } = setup(t);
  const plan = meta(['plan']);
  assert.equal(plan.action, 'create');
  assert.equal(plan.owner, 'standalone');
  assert(!existsSync(path));
  const apply = ['apply', '--plan', plan.digest];
  assert(meta(apply).changed);
  assert(!meta(apply).changed);
  assert.equal(meta(['plan']).action, 'unchanged');
  assert.equal(meta(['remove']).action, 'remove');
  assert(!existsSync(path));
  assert(!meta(['remove']).changed);
});

test('an unverified v1 backup cannot replace the installed guide', t => {
  const { meta, embedded, journal, read } = setup(t);
  const { targetId } = embedded(['apply', ...params, '--plan', embedded(['plan', ...params]).digest]);
  const current = read(skill);
  const backup = join(dirname(journal), targetId + '.skill-v1');
  writeFileSync(backup, legacy + 'unverified', { mode: 0o600 });
  assert.equal(meta(['plan', '--legacy'], 1).code, 'SETUP_CONFLICT');
  assert.equal(read(skill), current);
  assert(embedded(['remove', '--target', targetId]).removed);
  assert(!existsSync(backup));
});
