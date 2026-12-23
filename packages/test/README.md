# @rnbox/test

Check a React Native workflow against one running app. A joint wait succeeds only when all conditions hold in the same snapshot. On failure, `TestFailure.report` records the stage and the last observations.

## Run a check

Use Node 26. In a separate tools directory, run `npm install --ignore-scripts --save-exact rnbox@0.2.0 @rnbox/test@0.2.0`. [Connect your Debug app](https://rnbox.dev/docs/install/) with inspection and press enabled.

Save this as `check.mts` beside the tools directory's `package.json`. From the app root, run `node /path/to/tools/check.mts` with the verified binding. Replace the Relay test IDs with your own.

```ts
import { connect } from 'rnbox';
import { createTest } from '@rnbox/test';

const app = await connect();
try {
  const test = createTest(app);
  await test.wait({ testID: 'create' });
  await test.press({ testID: 'create' });
  await test.wait([{ testID: 'title' }, { testID: 'discard', absent: true }]);
} finally {
  await app.close();
}
```

The press invokes an app handler. Check physical input separately on a device. See [workflow checks](https://rnbox.dev/docs/verify/) or run `rnbox skills e2e`.
