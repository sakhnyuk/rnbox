# Verify a React Native workflow

Use the trusted CLI from the app directory. Preserve RNBOX_HOME and RNBOX_CONTEXT. Check the expected connected target, runtime and connection, then inspect supported operations. Stop on a missing or ambiguous binding. Use synthetic data and keep results private.

```sh
rnbox status --json
rnbox inspect --json
```

## Reproduce a missing discard button

Start on a fresh Relay list. Replace the IDs for your app. Require inspect, press, fill and authorized testData for this value check. Without text access check visible structural changes and report the limitation. Protected fields stay hidden.

```sh
rnbox wait --test-id create --json
rnbox press --test-id create --json
rnbox wait --test-id title --json
rnbox fill --test-id title --text Draft42 --json
rnbox wait --test-id title --value Draft42 --json
rnbox wait --test-id discard --json
```

Run one step at a time. Confirm the initial state, issue each action once and wait for its effect. Separate waits can succeed on different trees. These commands exercise handlers. Physical interaction needs a device check.

## Check one snapshot with @rnbox/test

Save draft.mts beside the tools installation's node_modules. For built sources use a separate directory with node_modules/rnbox pointing to RNBOX_SOURCE and node_modules/@rnbox pointing to its node_modules/@rnbox. Run `node /absolute/path/to/draft.mts` from the app directory with a verified binding.

```ts
import { connect } from 'rnbox';
import { createTest, TestFailure } from '@rnbox/test';

if (!process.env.RNBOX_CONTEXT) throw Error('CONTEXT_REQUIRED');
const app = await connect();
try {
  const s = await app.status();
  const c = s.capabilities;
  if (!s.connected || !s.testData || !c.inspect || !c.press || !c.fill) throw Error('Check target');
  const run = createTest(app, { timeoutMs: 10000 });
  const create = { testID: 'create' };
  const title = { testID: 'title' };
  const discard = { testID: 'discard' };
  await run.find(create);
  await run.press(create);
  await run.wait([{ ...title, value: '' }, { ...discard, absent: true }]);
  await run.fill(title, 'Draft42');
  await run.wait([{ ...title, value: 'Draft42' }, discard]);
} catch (error) {
  if (!(error instanceof TestFailure)) throw error;
  const { stage, code, outcome, conditions } = error.report;
  console.error({ stage, code, outcome, conditions });
  process.exitCode = 1;
} finally {
  await app.close();
}
```

`find` requires one match. `check` reads once. `wait` retries until every condition matches one tree. The budget starts at createTest. Actions run once. Inspect an unknown outcome before retrying. After reload or STALE_REF verify the target and resolve fresh references.

On timeout read `TestFailure.report.conditions` in order. A first condition with `value: equal` and a second with `match: none` show that the last observed tree had the value but lacked the button. An unobserved condition, disconnect or target change cannot establish that. Repeat from the same initial state after the fix.
