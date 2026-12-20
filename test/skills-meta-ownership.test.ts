import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { skill, sourceRoot } from '../src/embedded-setup/changes.js';
import { temp } from './fixture.js';
import { params, setup } from './skills-meta-fixture.js';

for (const first of ['embedded', 'standalone']) {
  test('standalone survives bridge installation and either removal order, first ' + first, t => {
    const { meta, embedded, root, read, path, readJournal } = setup(t);
    meta(['apply', '--plan', meta(['plan']).digest]);
    const stamp = statSync(path).mtimeMs;
    const guide = read(skill);
    const plan = embedded(['plan', ...params]);
    assert(!plan.files.some((item: { path: string }) => item.path === skill));
    const args = ['apply', ...params, '--plan', plan.digest];
    const { targetId } = embedded(args);
    assert.equal(meta(['plan']).owner, 'standalone');
    assert.equal(statSync(path).mtimeMs, stamp);
    assert(!readJournal().files.some((item: { path: string }) => item.path === skill));
    const remove = ['remove', '--target', targetId];
    if (first === 'embedded') {
      assert(embedded(remove).removed);
      assert.equal(read(skill), guide);
      assert.equal(statSync(path).mtimeMs, stamp);
      assert(meta(['remove']).changed);
    } else {
      assert(meta(['remove']).changed);
      assert(!existsSync(path));
      assert(!embedded(args).changed);
      assert.equal(embedded(['verify', '--target', targetId], 1).code, 'NO_LISTENER');
      assert(embedded(remove).removed);
    }
    assert(!existsSync(join(root, '.agents')));
  });
}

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

test('new Embedded owns its skill and rejects lost ownership and mode changes', t => {
  const { meta, embedded, path, journal, read, root } = setup(t);
  const { targetId } = embedded(['apply', ...params, '--plan', embedded(['plan', ...params]).digest]);
  const result = meta(['plan']);
  assert.equal(result.action, 'unchanged');
  assert.equal(result.owner, 'embedded');
  const text = read(skill);
  assert(text.startsWith('---\nname: rnbox\ndescription: '));
  assert(text.split('\n').length <= 40);
  for (const part of ['RNBOX_SOURCE', 'skills --json', 'status --json', 'updates --json']) assert(text.includes(part));
  for (const part of ['{{', root, sourceRoot, targetId, '18764', 'connection.json']) assert(!text.includes(part));
  chmodSync(path, 0o644);
  assert.equal(meta(['plan'], 1).code, 'SETUP_CONFLICT');
  assert.equal(embedded(['remove', '--target', targetId], 1).code, 'SETUP_CONFLICT');
  chmodSync(path, 0o600);
  renameSync(journal, journal + '.moved');
  assert.equal(meta(['plan'], 1).code, 'SETUP_CONFLICT');
  assert.equal(read(skill), text);
  renameSync(journal + '.moved', journal);
  assert(embedded(['remove', '--target', targetId]).removed);
  assert(!existsSync(path));
});

test('usage, help and project errors are bounded and do not echo arbitrary arguments', t => {
  const { meta, path } = setup(t);
  for (const name of [[], ['plan'], ['apply'], ['remove']]) assert.match(meta([...name, '--help']).help, /--legacy/);
  for (const args of [[], ['apply'], ['apply', '--plan', 'UNTRUSTED'], ['remove', '--legacy'],
    ['plan', '--plan', 'UNTRUSTED'], ['plan', '--project', '.', '--project', '.'], ['UNTRUSTED']]) {
    const error = meta(args, 2);
    assert.equal(error.code, 'META_USAGE');
    assert(!JSON.stringify(error).includes('UNTRUSTED'));
  }
  assert.equal(meta(['plan', '--legacy'], 1).code, 'META_LEGACY');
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

test('an unknown or moved source in an old record is never consulted to find executable code', t => {
  const { meta, embedded, readJournal, journal, path } = setup(t);
  const { targetId } = embedded(['apply', ...params, '--plan', embedded(['plan', ...params]).digest]);
  meta(['apply', '--legacy', '--plan', meta(['plan', '--legacy']).digest]);
  const state = readJournal();
  state.sourceRoot = join(temp(t), 'unavailable');
  writeFileSync(journal, JSON.stringify(state));
  const plan = meta(['plan']);
  assert.equal(plan.action, 'migrate');
  meta(['apply', '--plan', plan.digest]);
  assert.equal(readJournal().sourceRoot, state.sourceRoot);
  assert(!readFileSync(path, 'utf8').includes(state.sourceRoot));
  assert(embedded(['remove', '--target', targetId]).removed);
});

test('never create a global user skill if HOME happens to be a project root', t => {
  const { meta, root, path } = setup(t);
  assert.equal(meta(['plan'], 1, 'process.env.HOME = ' + JSON.stringify(root)).code, 'SETUP_CONFLICT');
  assert(!existsSync(path));
});
