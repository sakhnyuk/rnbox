# @rnbox/performance

Measure React commits during a repeatable interaction in a running React Native app. Compare results only after checking the outcome and sample coverage.

## Measure one interaction

Use Node 26. In a separate tools directory, run `npm install --ignore-scripts --save-exact rnbox@0.2.0 @rnbox/performance@0.2.0`. [Connect your Debug app](https://rnbox.dev/docs/install/) with profiling, inspection, press and wait enabled.

Save this as `measure.mts` beside the tools directory's `package.json`. From the app root, run `node /path/to/tools/measure.mts` with the verified binding. Start on the Relay list or substitute your own test IDs.

```ts
import { connect } from 'rnbox';
import { measure } from '@rnbox/performance';

const app = await connect();
try {
  await app.wait({ testID: 'create' });
  const result = await measure(app, { record: true }, async ({ action, remainingMs }) => {
    await action(() => app.press({ testID: 'create' }, { timeoutMs: remainingMs() }));
    await app.wait({ testID: 'title' }, { timeoutMs: remainingMs() });
  });
  console.log(result.confirmed, result.complete, result.profile?.commits, result.failure);
} finally {
  await app.close();
}
```

Reset the initial state between runs. Debug profiles cannot establish device FPS. See [profiling](https://rnbox.dev/docs/performance/) or run `rnbox skills performance`.
