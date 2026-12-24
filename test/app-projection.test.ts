import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { projectNetwork, projectReact } from '@rnbox/client/embedded';
import { exampleResults } from './embedded-fixture.js';

test('common React views retain safe fields without exposing anonymous or nested values', () => {
  const model = exampleResults().react;
  const component = model.components[0]!;
  component.props = [{ name: 'password.count', value: '1234' }, { name: 'count', value: '3' }];
  component.hooks = [{ name: 'state[0]', value: '1234' }];
  component.changes = [
    { name: 'props.pin.count', before: '1234', after: '2345' },
    { name: 'context.Context[0]', before: '[absent]', after: '2345' },
    { name: 'styles.color', before: '#fff', after: '#ccc' },
  ];
  const view = projectReact(model).components[0]!;
  assert.deepEqual(view.props, [{ name: 'count', value: '3' }]);
  assert.deepEqual(view.hooks, [{ name: 'state[0]', value: '[redacted]' }]);
  assert.deepEqual(view.changes, [
    { name: 'context.Context[0]', before: '[absent]', after: '[redacted]' },
    { name: 'styles.color', before: '#fff', after: '#ccc' },
  ]);
});

test('only UUID action IDs pass through the common network view', () => {
  const model: import('zod').z.infer<typeof import('@rnbox/client/devtools').results.network> = { source: 'xhr', dropped: 0, pendingRequests: 0, requests: [] };
  const uuid = randomUUID();
  model.requests = [uuid, 'a'.repeat(36), '-'.repeat(36)].map((actionId, i) => ({
    id: i + 1, method: 'GET', state: 'done', ms: i, actionId,
  }));
  assert.deepEqual(projectNetwork(model).requests.map(r => r.actionId), [uuid, undefined, undefined]);
});
