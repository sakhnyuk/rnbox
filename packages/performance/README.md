# @rnbox/performance

Measure React commits during a repeatable interaction in a running React Native app. Compare results only after checking the outcome and sample coverage.

## Measure one interaction

Use Node 26 or newer. Run `npm install -D rnbox @rnbox/performance` in the app directory and [connect your Debug app](https://rnbox.dev/docs/install/). Check the live capabilities first.

Save this as `measure.mts` beside the app’s `package.json` outside the app bundle. From the app root, run `node measure.mts` with the intended app running. Start on the Relay list or substitute your own test IDs.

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
