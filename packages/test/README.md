# @rnbox/test

Check a React Native workflow against one running app. A joint wait succeeds only when all conditions hold in the same snapshot. On failure, `TestFailure.report` records the stage and the last observations.

## Run a check

Use Node 26 or newer. Run `npm install -D rnbox @rnbox/test` in the app directory and [connect your Debug app](https://rnbox.dev/docs/install/). Check the live capabilities first.

Save this as `check.mts` beside the app’s `package.json` outside the app bundle. From the app root, run `node check.mts` with the intended app running. Replace the Relay test IDs with your own.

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
