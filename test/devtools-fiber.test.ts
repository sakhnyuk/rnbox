import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, host } from './devtools-fixture.js';

test('current path wins over a shared child return link and a stale alternate', () => {
  const app = fixture();
  const other = fixture();
  const child = { ...host(18), return: { type: 'Stale' } };
  const old = { tag: 0, type: function Row() {}, memoizedProps: { disabled: true }, child };
  const root: any = { current: { child: old } };
  const q = { op: 'react', component: 'Row', tag: 18 };
  app.api.source({ props: old.memoizedProps }, 'Row.tsx', 7, 2);
  app.commit(root);
  const first = app.read(q).components[0];
  assert.equal(first.baseline, true);
  assert.equal(first.source.line, 7);
  const next = { ...old, memoizedProps: { disabled: false }, alternate: old };
  app.api.source({ props: next.memoizedProps }, 'Row.tsx', 8, 2);
  root.current = { child: next };
  app.commit(root);
  const result = app.read(q);
  assert.equal(result.components[0].id, first.id);
  assert.equal(result.components[0].source.line, 8);
  assert.deepEqual(result.components[0].changes, [{ name: 'props.disabled', before: 'true', after: 'false' }]);
  assert.equal(result.commits.length, 2);
  const owners = app.read({ op: 'owners', tags: [18, 23] }).owners;
  assert.equal(owners[0].components[0].name, 'Row');
  assert.match(owners[1].reason, /No current/);
  assert.equal(other.send(q).code, 'STALE_REF');
  const duplicate: any = { current: { child: host(18) } };
  app.commit(duplicate);
  assert.equal(app.send(q).code, 'AMBIGUOUS');
  duplicate.current.child = null;
  app.commit(duplicate);
  root.current.child = null;
  app.commit(root);
  assert.equal(app.send(q).code, 'STALE_REF');
});

test('details are bounded data descriptors and never serialize application strings or secrets', () => {
  const app = fixture();
  let calls = 0;
  const props: any = {
    password: 1234, bearerToken: true, note: 'PRIVATE', children: 'PRIVATE',
    get danger() { calls++; return 'PRIVATE'; },
    toJSON() { calls++; return 'PRIVATE'; },
    style: [{ opacity: 1 }, [{ opacity: 0.7, apiKey: 1234, fontFamily: 'PRIVATE' }]],
  };
  props.cycle = props;
  const dispatch = () => {};
  app.api.hook(['PRIVATE', dispatch], 'Form.tsx', 1, 1, 'password');
  const fiber = {
    tag: 0, type: function Form() {}, memoizedProps: props, child: host(42),
    memoizedState: { queue: { dispatch }, memoizedState: 1234,
      next: { queue: { dispatch() {} }, memoizedState: 'PRIVATE' } },
    dependencies: { firstContext: { context: { displayName: 'Theme' }, memoizedValue: 'PRIVATE' } },
  };
  app.commit({ current: { child: fiber } });
  const tree = app.read({ op: 'react' });
  assert.equal(tree.components[0].props, undefined);
  const result = app.read({ op: 'react', tag: 42 });
  const component = result.components[1];
  assert.deepEqual(component.styles[0], { name: 'opacity', value: '0.7' });
  assert.equal(component.hooks[0].value, '[redacted]');
  assert.equal(component.context[0].value, '[redacted]');
  assert.doesNotMatch(JSON.stringify(result), /1234|password|bearerToken|PRIVATE|apiKey/);
  assert.equal(calls, 0);
  fiber.child.memoizedProps = { secureTextEntry: true };
  assert.equal(app.send({ op: 'react', tag: 42 }).code, 'UNSUPPORTED');
});

test('navigation reads the current provider without invoking navigation getters or disclosing params', () => {
  const app = fixture();
  const state = { index: 1, routes: [{ name: 'Home' }, { name: 'Form', params: { password: 'PRIVATE' } }] };
  const value = { getState() { assert.fail(); }, setState() {}, state };
  const child = { tag: 0, type: function BaseNavigationContainer() {}, child: { tag: 10, memoizedProps: { value } } };
  app.commit({ current: { child } });
  assert.deepEqual(app.read({ op: 'owners', tags: [] }).route, { name: 'Form', source: 'react' });
});

test('reject unsupported hook, missing initialize marker, unknown fields and hostile graphs', () => {
  for (const options of [{ noMarker: true }, { noHook: true }]) {
    const app = fixture(options);
    assert.equal(app.send({ op: 'react' }).code, 'UNSUPPORTED');
    assert.equal(app.read({ op: 'beginAction', kind: 'press', tag: 1, actionId: 'a' }).armed, false);
    assert.equal(app.read({ op: 'endAction', kind: 'press', tag: 1, actionId: 'a' }).handlerDelivered, 'unknown');
  }
  const app = fixture();
  assert.equal(app.send({ op: 'react', script: 'exec' }, true).code, 'UNSUPPORTED');
  const child: any = host(1);
  child.child = child;
  app.commit({ current: { child } });
  assert.equal(app.send({ op: 'owners', tags: [1] }).code, 'UNSUPPORTED');
});

test('instrumentation never reads getters on JSX elements or hook pairs', () => {
  const { api } = fixture();
  const element = { get props() { return assert.fail('accessed props getter'); } };
  const pair = { get 1() { return assert.fail('accessed dispatch getter'); } };
  assert.equal(api.source(element, 'Row.jsx', 1, 1), element);
  assert.equal(api.hook(pair, 'Row.jsx', 1, 1, 'count'), pair);
});

test('a wide tree stays within bridge limits with explicit omissions and no details until requested', () => {
  const app = fixture();
  let child: any;
  for (let i = 1; i <= 700; i++) {
    const props = { disabled: true };
    app.api.source({ props }, 'src/' + 'a'.repeat(450) + '.tsx', 1, 1);
    child = { ...host(i, props), sibling: child };
  }
  app.commit({ current: { child } });
  const result = app.read({ op: 'react' });
  assert.equal(result.omitted + result.components.length, 700);
  assert.ok(result.omitted > 0);
  const owners = app.read({ op: 'owners', tags: Array.from({ length: 512 }, (_, i) => i + 1) });
  assert.ok(owners.omitted > 0);
  assert.equal(owners.owners.length + owners.omitted, 512);
});

test('numeric state without a known label is opaque, including unrecognized context and hooks', () => {
  const app = fixture();
  const child = {
    tag: 0, type: function Login() {}, memoizedState: { queue: { dispatch() {} }, memoizedState: 314159 },
    dependencies: { firstContext: { context: {}, memoizedValue: 314159 } },
  };
  app.commit({ current: { child } });
  assert.doesNotMatch(JSON.stringify(app.read({ op: 'react', component: 'Login' })), /314159/);
});

test('initial route uses a single mounted native stack before container state exists', () => {
  const app = fixture();
  const state = { index: 0, routes: [{ name: 'Inbox', params: { key: 'PRIVATE' } }] };
  const stack = { tag: 0, type: function NativeStackView() {}, memoizedProps: { state, descriptors: {}, navigation: {} } };
  const root = { current: { child: stack } };
  app.commit(root);
  const read = () => app.read({ op: 'owners', tags: [] }).route;
  assert.deepEqual(read(), { source: 'react', name: 'Inbox' });
  Object.assign(stack, { sibling: { ...stack } });
  assert.equal(read().name, undefined);
});
