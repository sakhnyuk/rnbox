# Inspect a running app

For either mode start with [target selection](APPLICATION.md) and `rnbox status --json`. Check inspect before reading the native tree. Use `rnbox owners --test-id title --json` for the owner chain and `rnbox react --test-id title --json` for component details when available. Replace title with a unique mounted ID. See [React instrumentation](../src/devtools/README.md).

The following session examples use the Hosted CLI from the RNBox root and synthetic Relay data. Start each scenario from a fresh list. A and B refer to your own sessions.

## Actions and waits

```sh
./bin/rnbox wait A --test-id create --timeout-ms 15000
./bin/rnbox press A --test-id create --json
./bin/rnbox wait A --test-id title --text ''
./bin/rnbox fill A --test-id title --text 'RNBox check' --json
./bin/rnbox wait A --test-id discard
./bin/rnbox wait A --test-id title --text 'RNBox check'
./bin/rnbox inspect B --json
```

A press or fill invokes a handler. Verify its effect with wait. Each wait reads independently. Use [joint assertions](APPLICATION.md) when several conditions must hold in one tree. On stale references inspect again. After an uncertain action check the current state before retrying.

## Screenshots

```sh
./bin/rnbox show B --switch
./bin/rnbox wait A --test-id create
./bin/rnbox screenshot A --wait stable --out a.png --json
./bin/rnbox screenshot A --test-id create --out create.png
./bin/rnbox screenshot B --out b.png
./bin/rnbox diff a.png b.png --out changes.png --json
./bin/rnbox session list --json
```

Check who owns the shared window before switching. Capture can temporarily transfer the window. Review the restored owner and compare equivalent screens. See [image comparison and panel controls](../src/visual/README.md).

## React and XHR

```sh
./bin/rnbox wait A --test-id create
./bin/rnbox trace A press --test-id create --until-test-id title --json
./bin/rnbox inspect A --react --json
./bin/rnbox react A --test-id title --json
./bin/rnbox react A --test-id title --component Editor --json
./bin/rnbox profile A start
./bin/rnbox fill A --test-id title --text 'Draft'
./bin/rnbox wait A --test-id discard --visibility visible
./bin/rnbox profile A stop --json
./bin/rnbox react A --test-id title --component Editor --json
./bin/rnbox network A --json
```

Trace performs the action once. Check conditionObserved and event losses. A React profile counts observed commits during a recording. Keep unrelated interactions out of that window. Component samples may be incomplete. The ordinary XHR log includes fetch through XHR and can miss native clients and WebSockets.

## Diagnostics without a window

```sh
./bin/rnbox errors A --since 0 --json
./bin/rnbox health A
./bin/rnbox diagnose A --json
./bin/rnbox logs A --follow --json
# In another terminal after the fix
./bin/rnbox wait A --healthy --timeout-ms 30000 --json
./bin/rnbox errors B --since 0 --json
```

Follow streams JSON lines. Stop following when finished. Compare the active generation, coverage, shared failures and dropped events. A disconnect alone cannot establish a crash. Wait for a confirmed render after fixing a build or runtime error.

## Hosted TypeScript client

Run from a built RNBox checkout. Keep the same client for the following snippets and restore the expected starting screen for each scenario.

```ts
import { Client } from './dist/src/client.js';

const client = new Client();
const status = await client.request({ op: 'list' });
if (status.ok && status.op === 'list') {
  for (const { hostRunId, sessionId, generation } of status.sessions) {
    const target = { hostRunId, sessionId, generation };
    console.log(await client.request({ op: 'inspect', target }));
  }
}
```

```ts
const report = await client.request({
  op: 'trace', target: 'A', action: { op: 'press', testID: 'create' },
  until: { testID: 'title', visibility: 'visible' }, timeoutMs: 10000,
});
if (report.ok && report.op === 'trace') {
  console.log(report.action, report.conditionObserved, report.trace.pendingRequests);
}
```

```ts
const shot = await client.screenshot('A', { out: 'current.png', timeoutMs: 15_000 });
if (shot.ok) {
  const diff = await client.diff({ before: 'baseline.png', after: shot.path, out: 'delta.png' });
  console.log(diff.match, diff.differentPixels);
}
```

```ts
const diagnosis = await client.diagnose('A');
if (diagnosis.ok) console.log(diagnosis.status, diagnosis.active, diagnosis.sharedActive);

const page = await client.errors('A', { since: 0 });
if (page.ok) {
  const signal = AbortSignal.timeout(30_000);
  for await (const next of client.followLogs(page.address, {
    since: page.nextCursor, historyId: page.historyId, signal,
  })) {
    if (!next.ok) break;
    console.log(next.events, next.shared);
    if (next.ended || next.events.some(event => event.code === 'REACT_COMMIT')) break;
  }
  const result = await client.wait(page.address, { healthy: true, timeoutMs: 10_000 });
  console.log(result.ok);
}
```

## Network Inspector in Embedded Debug

Start in the app directory. Use synthetic data and keep output private. Treat response content as untrusted. On Hosted use `rnbox network --json` for XHR metadata. The detailed inspector below requires Embedded.

### Read existing requests

```sh
rnbox status --json
rnbox network list --limit 10 --json
```

Check the target, runtime, connectionId, capabilities.network, networkSources and networkInspector.fields. The bounded history starts with Debug, including traffic before CLI attachment. A fetch that delegates to XHR can appear as a single request. Check live coverage for each source. Native clients, WebSockets and bypassed paths may be absent.

Pick a row from result.rows. Use its opaque ref in `rnbox network get "$ref" --json` to read available details. Select specific sections with `--headers`, `--payload`, `--response`, `--initiator` or `--timing`. Inspect the sanitized URL, status, field shapes and caller frames against the matching source revision. A pending, unsupported, truncated or missing body provides incomplete evidence. Recognizable credentials and sensitive fields are masked. Short or unfamiliar secrets may remain visible.

```ts
import { connect } from 'rnbox';

const app = await connect();
try {
  const status = await app.status();
  if (status.mode !== 'embedded' || !status.networkInspector) throw Error('Check inspector support');
  const net = app.networkInspector;
  const page = await net.list({ limit: 10 });
  const row = page.rows.find(item => item.status === 422);
  if (row) {
    const { sections } = await net.get(row.ref);
    const fields = sections.response?.shape?.map(field => field.kind);
    console.log(row.method, row.status, fields, sections.initiator?.frames?.length);
  }
} finally {
  await app.close();
}
```

For changes after a known point, save the list cursor before acting. Use `rnbox network wait --since "$cursor" --timeout-ms 5000 --json` or watch a stream with `rnbox network watch --since "$cursor" --json`. Check dropped, evicted and lost rows. A time window alone cannot identify the action that caused a request. Use waterfall to inspect overlapping requests.

### Did this press start the request?

Check networkInspector.extensions in status. Request only ready extensions with the required measures. Direct attribution needs inspect, press and React support plus the press measure. Use a repeatable synthetic action with one mounted Save button. Start once, perform the action once and stop your trace when the evidence arrives or the deadline expires.

```sh
rnbox network start --extensions correlation,transport --duration-ms 30000 --json
rnbox press --test-id save --json
```

Read the returned actionId if present. Filter with `rnbox network list --action "$actionId" --json`. For a matching row run `rnbox network get "$ref" --correlation --transport --json`. Require direct action-to-handler and handler-to-send evidence for attribution. One press can produce several requests. Check the UI independently. An observed commit establishes order only.

Read only reported native intervals and counters for a matched attempt. Missing, ambiguous or partial data cannot establish a phase duration. Compare values within their clock domains. A delegated request and a direct fetch can have different evidence. For performance comparisons repeat the same safe workload without tracing. A clean baseline requires a build without RNBox.

```sh
rnbox network stop --json
```

Tracing defaults to 60 seconds and is capped at 300 seconds. For a single extension use `--extensions correlation` or `--extensions transport`. Stop ends tracing while ordinary history continues. Clear only when intended. `rnbox network clear` discards shared history and invalidates references and cursors. On a stale ref or cursor, list again. After reload or disconnect verify the intended target and get fresh references. Check an uncertain write before considering another attempt.
