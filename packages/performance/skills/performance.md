# Compare React work during an interaction

From the app root use the trusted CLI with the same RNBOX_HOME and RNBOX_CONTEXT. Check the expected connected target, runtime, connectionId and capabilities. Stop on lost bindings. Use synthetic data. The Relay example needs a mounted title field, profile, inspect, fill and authorized text access.

```sh
rnbox status --json
rnbox inspect --json
```

## Inspect one recording

Start with a different value in the editor. Avoid unrelated interactions. Only stop your own recording, including on early exit when ownership is known.

```sh
rnbox profile start --json
rnbox fill --test-id title --text Draft42 --json
rnbox wait --test-id title --value Draft42 --json
rnbox profile read --json
rnbox profile stop --json
```

Check commit count, dropped events and component coverage. Missing samples limit attribution. A React profile cannot establish native frame rate or input latency.

## Compare control and recorded runs

Save measure.mts beside the tools installation's node_modules. For built sources link node_modules/rnbox to RNBOX_SOURCE and node_modules/@rnbox to its node_modules/@rnbox in a separate directory. Run `node /absolute/path/to/measure.mts control` and `node /absolute/path/to/measure.mts record` from the app directory. Restore the same initial state for each run.

```ts
import { connect, selectNode } from 'rnbox';
import { analyze, measure } from '@rnbox/performance';

const mode = process.argv[2];
if (mode !== 'record' && mode !== 'control') throw Error('Choose control or record');
if (!process.env.RNBOX_CONTEXT) throw Error('CONTEXT_REQUIRED');
const app = await connect();
try {
  const s = await app.status();
  const c = s.capabilities;
  if (!s.connected || !s.testData || !c.inspect || !c.fill || !c.profile) throw Error('Check target');
  const field = selectNode(await app.inspect(), 'title');
  if (field.value !== '') throw Error('Expected empty field');
  const row = await measure(app, { record: mode === 'record', settleMs: 400 },
    async ({ action, remainingMs }) => {
      await action(() => app.fill(field.ref, 'Draft42', { timeoutMs: remainingMs() }));
      await app.wait({ testID: 'title', value: 'Draft42' }, { timeoutMs: remainingMs() });
    });
  if (!row.complete || !row.confirmed) {
    console.error(row.failure, row.cleanup);
    process.exitCode = 1;
  } else {
    const { react, verdict, reasons } = analyze(row);
    console.log(mode, row.conditionMs, row.windowMs, row.startMs, row.stopMs,
      react?.commits, react?.timing, react?.scanMs, react?.issues, row.xhr, verdict, reasons);
  }
} finally {
  await app.close();
}
```

Route every write through action and confirm its effect before returning. conditionMs spans the first action through confirmation in Node. windowMs also includes settling time. Use equal windows for comparisons. A control with record disabled has no commit count.

Warm up first. Alternate order within pairs and retain failures and missing observations. Compare paired conditionMs differences within the same build, platform and generation. Check confirmed, complete and dropped before interpreting results.

Expect undetermined when evidence is incomplete. Review analyze(row) locally for reasons, react.instances, react.chains, setter sources and XHR. Claim isolation only when all sources and actions are accounted for. For API scenarios read `rnbox skills network`, save the cursor before acting, wait in the same context and verify UI state and request count independently.
