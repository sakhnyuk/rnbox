import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { skill } from '../src/embedded-setup/changes.js';
import { temp } from './fixture.js';
import { metaArgs, params, setup } from './skills-meta-fixture.js';

// Intercept only child process filesystem calls after a successful mutation.
function interrupt(op: string, suffix: string, effect = 'process.exit(23)') {
  return `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    const op = ${JSON.stringify(op)}, original = fs[op];
    fs[op] = (...args) => {
      const result = original(...args);
      if (String(args[op === 'renameSync' || op === 'linkSync' ? 1 : 0]).endsWith(${JSON.stringify(suffix)})) {
        fs[op] = original;
        syncBuiltinESMExports();
        ${effect}
      }
      return result;
    };
    syncBuiltinESMExports();`;
}

for (const [op, suffix] of [
  ['mkdirSync', '/skills'], ['writeFileSync', '/SKILL.md'], ['renameSync', '.pending'],
  ['renameSync', '/.agents'], ['renameSync', '.meta'], ['unlinkSync', '.pending'], ['linkSync', '/SKILL.md'],
] as const) {
  test('resume standalone publication after ' + op + ' ' + suffix, t => {
    const { meta, path, journal, root } = setup(t);
    if (op === 'linkSync') mkdirSync(dirname(path), { recursive: true });
    const args = ['apply', '--plan', meta(['plan']).digest];
    meta(args, 23, interrupt(op, suffix));
    meta(args);
    assert.equal(meta(['plan']).action, 'unchanged');
    for (const file of [path, journal + '.meta']) {
      const stat = statSync(file);
      assert.equal(stat.mode & 0o777, 0o600);
      assert.equal(stat.nlink, 1);
    }
    meta(['remove']);
    assert.equal(existsSync(join(root, '.agents')), op === 'linkSync');
    assert.deepEqual(readdirSync(dirname(journal)), []);
  });
}

for (const [op, suffix] of [
  ['renameSync', '.pending'], ['unlinkSync', '/SKILL.md'], ['rmdirSync', '/rnbox'],
  ['rmdirSync', '/skills'], ['rmdirSync', '/.agents'], ['unlinkSync', '.meta'], ['unlinkSync', '.pending'],
] as const) {
  test('resume standalone removal after ' + op + ' ' + suffix, t => {
    const { meta, root, journal } = setup(t);
    meta(['apply', '--plan', meta(['plan']).digest]);
    meta(['remove'], 23, interrupt(op, suffix));
    meta(['remove']);
    assert(!existsSync(join(root, '.agents')));
    assert.deepEqual(readdirSync(dirname(journal)), []);
  });
}

for (const suffix of ['.pending', '/SKILL.md', '.json']) {
  test('resume migration after publishing ' + suffix + ' without overwriting edits', t => {
    const { meta, embedded, read, file, path, readJournal, journal } = setup(t);
    const args = ['apply', ...params, '--plan', embedded(['plan', ...params]).digest];
    const { targetId } = embedded(args);
    const expected = readJournal();
    const current = read(skill);
    meta(['apply', '--legacy', '--plan', meta(['plan', '--legacy']).digest]);
    const migrate = ['apply', '--plan', meta(['plan']).digest];
    meta(migrate, 23, interrupt('renameSync', suffix));
    assert.equal(statSync(journal + '.pending').mode & 0o777, 0o600);
    assert.equal(meta(['plan'], 1).code, 'META_PENDING');
    assert.equal(meta(['remove'], 1).code, 'META_PENDING');
    assert.equal(embedded(['remove', '--target', targetId], 1).code, 'META_PENDING');
    const before = read(skill);
    file(skill, before + 'edited');
    assert.equal(meta(migrate, 1).code, 'SETUP_CONFLICT');
    assert.equal(read(skill), before + 'edited');
    file(skill, before);
    assert(meta(migrate).changed);
    assert.equal(read(skill), current);
    assert.deepEqual(readJournal(), expected);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert(!embedded(args).changed);
    assert(embedded(['remove', '--target', targetId]).removed);
  });
}

test('an interrupted removal does not delete an identical replacement', t => {
  const { meta, path, file, read } = setup(t);
  meta(['apply', '--plan', meta(['plan']).digest]);
  const content = read(skill);
  meta(['remove'], 23, interrupt('unlinkSync', '/SKILL.md'));
  file(skill, content);
  chmodSync(path, 0o600);
  assert.equal(meta(['remove'], 1).code, 'SETUP_CONFLICT');
  assert.equal(read(skill), content);
});

test('the same project lock excludes competing homes and bridge installation', async t => {
  const { meta, embedded, root, env } = setup(t);
  const other = temp(t);
  const apply = ['apply', '--plan', meta(['plan']).digest];
  const bridge = ['apply', ...params, '--plan', embedded(['plan', ...params]).digest];
  const pause = interrupt('renameSync', '.pending', `
    fs.writeSync(1, 'locked\\n');
    fs.readSync(0, Buffer.alloc(1), 0, 1, null);`);
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(pause),
    ...metaArgs, ...apply, '--json'], { cwd: root, env, timeout: 15000 });
  const closed = once(child, 'close');
  try {
    const [data] = await once(child.stdout, 'data');
    assert.equal(data.toString(), 'locked\n');
    assert.equal(meta(['remove'], 1).code, 'BUSY');
    assert.equal(meta(apply, 1, '', other).code, 'BUSY');
    assert.equal(embedded(bridge, 1).code, 'BUSY');
  } finally {
    child.stdin.end('1');
    const [code] = await closed;
    assert.equal(code, 0);
  }
  assert(!meta(apply).changed);
  meta(['remove']);
});

for (const [op, suffix] of [
  ['writeFileSync', '.skill-stage'], ['renameSync', '.skill'], ['linkSync', '/SKILL.md'], ['unlinkSync', '.skill-stage'],
] as const) {
  test('Embedded apply recovers publication after ' + op + ' ' + suffix, t => {
    const { embedded, journal, path } = setup(t);
    const args = ['apply', ...params, '--plan', embedded(['plan', ...params]).digest];
    embedded(args, 23, interrupt(op, suffix));
    const { targetId } = embedded(args);
    const proof = join(dirname(journal), targetId + '.skill');
    assert.equal(statSync(proof).mode & 0o777, 0o600);
    assert.equal(statSync(path).nlink, 1);
    const remove = ['remove', '--target', targetId];
    embedded(remove, 23, interrupt('unlinkSync', '.skill'));
    assert(embedded(remove).removed);
    assert.deepEqual(readdirSync(dirname(journal)), []);
  });
}

test('identity proof follows migration, legacy rollback and removal across interruptions', t => {
  const { embedded, meta, journal, path, file, read } = setup(t);
  const args = ['apply', ...params, '--plan', embedded(['plan', ...params]).digest];
  const { targetId } = embedded(args);
  const proof = join(dirname(journal), targetId + '.skill');
  const remove = ['remove', '--target', targetId];
  function rejectReplacement() {
    const text = read(skill);
    renameSync(path, path + '.saved');
    file(skill, text);
    chmodSync(path, 0o600);
    assert.equal(meta(['plan'], 1).code, 'SETUP_CONFLICT');
    assert.equal(embedded(args, 1).code, 'SETUP_CONFLICT');
    assert.equal(embedded(remove, 1).code, 'SETUP_CONFLICT');
    assert.equal(read(skill), text);
    renameSync(path + '.saved', path);
  }
  rejectReplacement();
  const rollback = ['apply', '--legacy', '--plan', meta(['plan', '--legacy']).digest];
  meta(rollback, 23, interrupt('unlinkSync', '.skill'));
  meta(rollback);
  assert(!existsSync(proof));
  assert(!embedded(args).changed);
  const migrate = ['apply', '--plan', meta(['plan']).digest];
  meta(migrate, 23, interrupt('renameSync', '.skill'));
  meta(migrate);
  rejectReplacement();
  renameSync(proof, proof + '.saved');
  assert.equal(embedded(remove, 1).code, 'SETUP_CONFLICT');
  renameSync(proof + '.saved', proof);
  assert(embedded(remove).removed);
  assert.deepEqual(readdirSync(dirname(journal)), []);
});

test('a failed write identifies the pending operation and the original command can resume it', t => {
  const { meta, journal } = setup(t);
  const plan = meta(['plan']);
  const args = ['apply', '--plan', plan.digest];
  const error = meta(args, 1, interrupt('renameSync', '/.agents', 'throw Error("UNTRUSTED")'));
  assert.equal(error.code, 'META_PENDING');
  assert(error.hint.includes(plan.digest));
  assert(!error.hint.includes('UNTRUSTED'));
  assert(meta(args).changed);
  assert(!existsSync(journal + '.pending'));
  meta(['remove']);
});
