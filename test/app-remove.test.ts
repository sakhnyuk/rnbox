import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { bind } from '../src/app/index.js';
import { bindTarget, choose, forgetEmbeddedState, key, profilePath, type Target } from '../src/app/registry.js';
import { withListenerStopped } from '../src/embedded-cli/index.js';
import { installationFixture } from './embedded-fixture.js';
import { project, temp } from './fixture.js';

test('removal is scoped to one installation and leaves no implicit fallback', t => {
  const home = temp(t), root = project(t);
  const local: Target = { mode: 'embedded', item: installationFixture('android', root) };
  const other: Target = { mode: 'embedded', item: installationFixture('ios', root) };
  const hosted: Target = { mode: 'hosted', platform: 'android', name: 'A',
    address: { hostRunId: 'host', sessionId: 'session', generation: 1 } };
  const id = local.item.installationId;
  const a = bindTarget(home, root, local);
  const b = bindTarget(home, root, local);
  const h = bindTarget(home, root, hosted);
  const sibling = bindTarget(home, root, other);
  const profile = new DatabaseSync(profilePath(home, root, id));
  t.after(() => profile.close());
  profile.exec("CREATE TABLE recording (id INTEGER PRIMARY KEY); INSERT INTO recording VALUES (1); BEGIN IMMEDIATE");
  const clear = () => forgetEmbeddedState(home, root, id);
  assert.throws(clear, { code: 'BUSY' });
  assert.equal(choose(home, root, { contextId: a }, [local]).target, local);
  profile.exec('COMMIT');
  clear();
  clear();
  assert.equal(profile.prepare('SELECT * FROM recording').get(), undefined);
  for (const contextId of [a, b])
    assert.throws(() => choose(home, root, { contextId }, [hosted]), { code: 'CONTEXT_LOST' });
  assert.equal(choose(home, root, { contextId: h }, [hosted, other]).target, hosted);
  assert.equal(choose(home, root, { contextId: sibling }, [hosted, other]).target, other);
  assert.throws(() => forgetEmbeddedState(home, root, '../' + id), { code: 'INVALID_OPTIONS' });
});

test('a redirected binding is not followed and the last removed binding still guards the project', t => {
  const home = temp(t), root = project(t);
  const item = installationFixture('ios', root);
  const contextId = bindTarget(home, root, { mode: 'embedded', item });
  const dir = join(home, 'contexts', key(root));
  const path = join(dir, contextId + '.json');
  const link = join(dir, randomUUID() + '.json');
  symlinkSync(path, link);
  const clear = () => forgetEmbeddedState(home, root, item.installationId);
  assert.throws(clear, { code: 'UNSAFE_STATE' });
  assert(existsSync(path));
  unlinkSync(link);
  clear();
  assert(!existsSync(path));
  assert(!existsSync(join(home, 'profiles')));
  const next: Target = { mode: 'embedded', item: installationFixture('ios', root) };
  assert.throws(() => choose(home, root, {}, [next]), { code: 'CONTEXT_REQUIRED' });
});

test('a concurrent bind cannot recreate local state after unpublishing an installation', async t => {
  const home = temp(t), root = project(t);
  const old = { ...process.env };
  process.env.RNBOX_HOME = home;
  delete process.env.RNBOX_CONTEXT;
  t.after(() => { process.env = old; });
  const item = installationFixture('android', root);
  const dir = join(home, 'embedded', 'installations', item.installationId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'installation.json'), JSON.stringify(item), { mode: 0o600 });
  const clear = () => forgetEmbeddedState(home, root, item.installationId);
  assert.throws(clear, { code: 'BUSY' });
  let pending: Promise<string> | undefined;
  await withListenerStopped(item, async () => {
    pending = bind({ project: root, targetId: item.installationId }).catch(e => e.code);
    await delay(100);
    rmSync(dir, { recursive: true });
    clear();
  });
  assert.equal(await pending, 'NO_TARGET');
  assert(!existsSync(join(home, 'contexts')));
});
