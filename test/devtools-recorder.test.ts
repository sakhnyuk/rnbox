import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, host } from './devtools-fixture.js';

const trace = { op: 'trace', actionId: 'a', recordingId: 'r' };

test('timing subtracts only fresh direct children, never samples tree details outside recording', () => {
  const app = fixture();
  let visits = 0;
  const reused = { tag: 0, get type() { visits++; return function Reused() {}; }, actualDuration: 100 };
  const old = { tag: 0, type: function Work() {}, child: reused, actualDuration: 100 };
  const root: any = { current: { mode: 2, child: old, actualDuration: 110 } };
  app.commit(root);
  assert.equal(visits, 0);
  app.read({ op: 'profile', mode: 'start' });
  const fresh = { ...host(3), actualDuration: 2, sibling: reused };
  root.current = { mode: 2, actualDuration: 9, child: { ...old, alternate: old, flags: 1, actualDuration: 8, child: fresh } };
  app.commit(root);
  const profile = app.read({ op: 'profile', mode: 'stop' });
  assert.equal(profile.commits, 1);
  assert.equal(profile.inclusiveMs, 9);
  assert.deepEqual(profile.top, [{ name: 'Work', renders: 1, inclusiveMs: 8, selfMs: 6 }]);
  visits = 0;
  app.commit(root);
  assert.equal(visits, 0);
});

test('recording ownership, expiry, timing unavailable and bounded trace/commit history', () => {
  const app = fixture();
  const root = { current: { child: host(5) } };
  app.commit(root);
  app.read({ ...trace, mode: 'start' });
  assert.equal(app.send({ op: 'profile', mode: 'start' }).code, 'SESSION_BUSY');
  assert.equal(app.send({ ...trace, mode: 'stop', actionId: 'stale' }).code, 'NOT_FOUND');
  for (let i = 0; i < 230; i++) app.commit(root);
  const result = app.read({ ...trace, mode: 'read' });
  assert.equal(result.events.length, 200);
  assert.equal(result.dropped, 30);
  assert.equal(result.profile.timing, false);
  assert.equal(result.profile.inclusiveMs, undefined);
  assert.equal(app.read({ op: 'react' }).commits.length, 100);
  app.tick(1001);
  assert.equal(app.send({ ...trace, mode: 'stop' }).code, 'NOT_FOUND');
  app.read({ op: 'profile', mode: 'start' });
});

test('trace captures mount/update/unmount and keeps explicit reads independent', () => {
  const app = fixture();
  const root: any = { current: { child: host(2) } };
  app.commit(root);
  app.read({ ...trace, mode: 'start' });
  const first = { tag: 0, type: function Work() {}, memoizedProps: { enabled: true }, child: host(3) };
  app.api.source({ props: first.memoizedProps }, 'Main.js', 3, 1);
  root.current.child = first;
  app.commit(root);
  const next = { ...first, alternate: first, memoizedProps: { enabled: false } };
  app.api.source({ props: next.memoizedProps }, 'Main.js', 3, 1);
  root.current.child = next;
  app.commit(root);
  assert.equal(app.read({ op: 'react', component: 'Work' }).components[0].baseline, true);
  root.current.child = null;
  app.commit(root);
  const events = app.read({ ...trace, mode: 'stop' }).events;
  assert.deepEqual(events.map((e: any) => e.components[0].phase), ['mount', 'update', 'unmount']);
  assert.equal(events[1].components[0].changes[0].name, 'props.enabled');
});

test('incomplete scans require a fresh baseline before attributing component renders', () => {
  const app = fixture();
  let slow = true;
  const work = { tag: 0, flags: 1, actualDuration: 99,
    get type() { if (slow) app.tick(51); return function Cached() {}; } };
  const root: any = { current: { mode: 2, child: work, actualDuration: 1 } };
  let tail: any = work;
  for (let i = 0; i < 70; i++) tail = tail.sibling = host(i + 1);
  app.commit(root);
  app.read({ ...trace, mode: 'start' });
  slow = false;
  app.commit(root);
  const result = app.read({ ...trace, mode: 'stop' });
  assert.ok(result.profile.omitted > 0);
  assert.deepEqual(result.profile.top, []);
  assert.deepEqual(result.events[0].components, []);
});
