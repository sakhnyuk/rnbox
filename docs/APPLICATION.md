# One workflow for Embedded and Hosted

Run from the app directory after [installing the bridge](EMBEDDED-SETUP.md) or [creating a session](SESSIONS.md). Both implement [AppClient](../packages/client/src/app.ts). Use [Client](../src/client.ts) for Hosted lifecycle and windows.

## Select the app

Read `rnbox skills --json` and the relevant [topics](SKILLS.md). With one unbound target use `await connect()`. With several, pass `targetId` or the Hosted `session` name. The CLI accepts `--target <id>` or `--session A`. Ambiguous status returns `connected: false`, `AMBIGUOUS_TARGET` and candidates in `targets`. Selection is independent of capabilities.

For multiple processes call `await bind({targetId})` once and pass the result in `RNBOX_CONTEXT`. For synthetic Hosted data use `await bind({session: 'A', testData: true})`. Embedded must allow text at installation. Context can restrict that permission further.

| Error | Recovery |
| --- | --- |
| NO_TARGET | Check the working directory and installation or session. |
| CONTEXT_REQUIRED or CONTEXT_LOST | Restore the task environment and verify the original target. |
| STALE_TARGET | Review the replacement address and bind explicitly. |
| STALE_REF | Read a fresh tree and resolve the node again. |

## Keep a recording with its owner

Use the same bound context across the CLI and TypeScript processes. Check `targetId`, `runtime` and `connectionId` before and after the action. A second context can use its own permitted actions without acquiring the recording. After reconnecting, discard stale references and cursors. Never switch to a different target to recover a lost binding.

For [request attribution](INSPECTION.md#did-this-press-start-the-request), check the Embedded bridge version, route permissions and live measures. An ordinary press or fill may succeed without an action ID. After an unknown outcome, verify the UI and server state before considering another write.

## Exercise the Relay editor

Start on a fresh list with synthetic text enabled. Verify targetId, runtime, connectionId, testData and capabilities before acting. Run each command separately and check its result.

```sh
rnbox status --json
rnbox inspect --json
rnbox press --test-id create --json
rnbox wait --test-id title --json
rnbox owners --test-id title --json
printf '%s' 'Test title' | rnbox fill --test-id title --stdin --json
rnbox wait --test-id title --value 'Test title' --json
rnbox wait --test-id discard --json
```

An action acknowledges invocation. Wait for the resulting state. Separate waits may observe different trees. Stop on unknown outcomes and inspect before retrying. Closing an app client releases its connection. Use the mode-specific commands for stopping the listener or server.

## Assert a draft in TypeScript

Resolve packages from the tools installation and run from the app directory. Use the same binding and a fresh list.

```ts
import { connect } from 'rnbox';
import { createTest } from '@rnbox/test';

const app = await connect();
try {
  const run = createTest(app, { timeoutMs: 10_000 });
  const title = { testID: 'title' };
  const value = 'Test draft';
  await run.wait({ testID: 'create' });
  await run.press({ testID: 'create' });
  await run.wait([{ ...title, value: '' }, { testID: 'discard', absent: true }]);
  await run.fill(title, value);
  await run.wait([{ ...title, value }, { testID: 'discard' }]);
} finally {
  await app.close();
}
```

Check all conditions on the same snapshot. On timeout examine the last observed conditions and distinguish a missing match from an unobserved one. See [joint assertions](../packages/test/skills/e2e.md).

## Measure React work

Start on a fresh list with a create button. Compare repeated trials with the same initial state. Check confirmation, coverage and dropped samples before drawing conclusions.

```ts
import { connect, selectNode } from 'rnbox';
import { analyze, measure } from '@rnbox/performance';

const app = await connect();
try {
  const observation = await measure(app, { record: true, settleMs: 400 },
    async ({ action, remainingMs }) => {
      const list = await app.inspect({ timeoutMs: remainingMs() });
      const { ref } = selectNode(list, 'create');
      await action(() => app.press(ref, { timeoutMs: remainingMs() }));
      await app.wait({ testID: 'title' }, { timeoutMs: remainingMs() });
    });
  if (!observation.complete) {
    console.error(observation.failure, observation.cleanup);
    process.exitCode = 1;
  } else {
    const { react, verdict, reasons } = analyze(observation);
    console.log(observation.conditionMs, react?.commits, react?.issues, verdict, reasons);
  }
} finally {
  await app.close();
}
```

See [profiling](../packages/performance/skills/performance.md) for control runs and interpretation.
