import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { skill, sourceRoot } from '../src/embedded-setup/changes.js';
import { temp } from './fixture.js';
import { setup } from './skills-meta-fixture.js';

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

test('plan is read-only and scoped to the selected project and home', t => {
  const { meta, root, home, path } = setup(t);
  const other = setup(t);
  const empty = join(temp(t), 'new');
  meta(['plan'], 0, '', empty);
  assert(!existsSync(empty));
  const args = ['apply', '--plan', meta(['plan', '--project', root]).digest];
  assert.equal(other.meta(args, 1).code, 'PLAN_CHANGED');
  assert.equal(meta(args, 1, '', empty).code, 'PLAN_CHANGED');
  assert(meta(args, 0, '', home).changed);
  assert.equal(meta(['remove'], 1, '', empty).code, 'SETUP_CONFLICT');
  assert(existsSync(path));
  assert(!existsSync(other.path));
});

test('refuse a file planted after plan, including identical text, or redirected parents', t => {
  const { meta, root, file, path, read } = setup(t);
  const apply = ['apply', '--plan', meta(['plan']).digest];
  const text = readFileSync(join(sourceRoot, 'src/embedded-setup/SKILL.md'), 'utf8');
  file(skill, text);
  chmodSync(path, 0o600);
  for (const args of [apply, ['plan'], ['remove']]) assert.equal(meta(args, 1).code, 'SETUP_CONFLICT');
  assert.equal(read(skill), text);
  const dir = join(root, '.agents');
  renameSync(dir, dir + '.user');
  symlinkSync(dir + '.user', dir);
  assert.equal(meta(apply, 1).code, 'SETUP_CONFLICT');
  assert.equal(read(skill), text);
});

test('standalone ownership requires the journal, private mode, original inode and file', t => {
  const { meta, path, root, journal } = setup(t);
  mkdirSync(join(root, '.agents'));
  meta(['apply', '--plan', meta(['plan']).digest]);
  const conflict = () => assert.equal(meta(['remove'], 1).code, 'SETUP_CONFLICT');
  chmodSync(path, 0o644);
  conflict();
  chmodSync(path, 0o600);
  renameSync(path, path + '.moved');
  conflict();
  copyFileSync(path + '.moved', path);
  conflict();
  unlinkSync(path);
  renameSync(path + '.moved', path);
  chmodSync(journal + '.meta', 0o644);
  conflict();
  unlinkSync(journal + '.meta');
  conflict();
  assert(existsSync(path));
});

test('standalone project guide stays local and preserves unrelated user files', t => {
  const { meta, file, read, root, home } = setup(t);
  file('.rnbox/embedded/app.txt', 'user data');
  meta(['apply', '--plan', meta(['plan']).digest]);
  const text = read(skill);
  assert(text.startsWith('---\nname: rnbox\ndescription: '));
  assert(text.split('\n').length <= 40);
  for (const part of ['./node_modules/.bin/rnbox', 'skills --json', 'status --json', 'updates --json']) assert(text.includes(part));
  for (const part of ['{{', 'RNBOX_SOURCE', root, sourceRoot, 'connection.json']) assert(!text.includes(part));
  file('.agents/skills/rnbox/notes.md', 'keep');
  file(skill, text + 'edit');
  assert.equal(meta(['remove'], 1).code, 'SETUP_CONFLICT');
  assert.equal(read(skill), text + 'edit');
  file(skill, text);
  meta(['remove']);
  assert.equal(read('.agents/skills/rnbox/notes.md'), 'keep');
  assert.equal(read('.rnbox/embedded/app.txt'), 'user data');
  assert(!existsSync(join(home, 'embedded')));
});

test('usage, help and project errors are bounded and do not echo arbitrary arguments', t => {
  const { meta, path } = setup(t);
  for (const name of [[], ['plan'], ['apply'], ['remove']]) assert.doesNotMatch(meta([...name, '--help']).help, /--legacy/);
  for (const args of [[], ['apply'], ['apply', '--plan', 'UNTRUSTED'], ['remove', '--legacy'],
    ['plan', '--plan', 'UNTRUSTED'], ['plan', '--project', '.', '--project', '.'], ['UNTRUSTED']]) {
    const error = meta(args, 2);
    assert.equal(error.code, 'META_USAGE');
    assert(!JSON.stringify(error).includes('UNTRUSTED'));
  }
  assert.equal(meta(['plan', '--legacy'], 2).code, 'META_USAGE');
  assert(!JSON.stringify(meta(['plan', '--project', 'UNTRUSTED'], 1)).includes('UNTRUSTED'));
  assert(!existsSync(path));
});

test('worktree roots keep separate ownership in one home, including from a subdirectory', t => {
  const first = setup(t);
  const second = setup(t);
  first.file('.git', 'gitdir: ../repo/.git/worktrees/one\n');
  second.file('.git', 'gitdir: ../repo/.git/worktrees/two\n');
  const args = ['apply', '--plan', first.meta(['plan']).digest];
  first.meta(args);
  const project = ['--project', join(second.root, 'android')];
  assert.equal(first.meta([...args, ...project], 1).code, 'PLAN_CHANGED');
  const plan = first.meta(['plan', ...project]);
  first.meta(['apply', ...project, '--plan', plan.digest]);
  first.meta(['remove', ...project]);
  assert(!existsSync(second.path));
  assert(existsSync(first.path));
  first.meta(['remove']);
});

test('never create a global user skill if HOME happens to be a project root', t => {
  const { meta, root, path } = setup(t);
  assert.equal(meta(['plan'], 1, 'process.env.HOME = ' + JSON.stringify(root)).code, 'SETUP_CONFLICT');
  assert(!existsSync(path));
});
