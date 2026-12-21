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

Metadata can show that the server returned HTTP 422. To inspect the rejected field, begin a new recording with an [approved policy](EMBEDDED-SETUP.md#network-inspector-profile). Prior summaries contain no bodies. Verify the binding, runtime, connectionId, capabilities.network and networkInspector.policy. UI text authorization is independent.

For the Relay policy, open task 101 with a unique save button. Use a shell with jq and check each result before continuing. Save the cursor before acting. Stop and clear your recording on exit when ownership and outcome are known.

```sh
rnbox network start --capture details --policy relay --json
cursor=$(rnbox network list --json | jq -er '.result.cursor')
rnbox press --test-id save --json
row=$(rnbox network wait --since "$cursor" --method PATCH --url /tasks/101 --timeout-ms 10000 --json)
ref=$(printf '%s\n' "$row" | jq -er '.result.ref')
rnbox network get "$ref" --payload --select /important --json
rnbox network get "$ref" --response --select /error --timeout-ms 3000 --json
rnbox network get "$ref" --initiator --timing --headers --json
rnbox network waterfall --since "$cursor" --json
rnbox network stop --json
rnbox network clear --details --json
```

The corresponding TypeScript helper uses the same policy and target.

```ts
import { connect } from 'rnbox';

async function inspectSave() {
  const app = await connect();
  try {
    const status = await app.status();
    if (!status.capabilities.press || !status.capabilities.network ||
        status.networkInspector?.policy !== 'relay') throw Error('Check target and policy');
    const net = app.networkInspector;
    const { id, cursor } = await net.start({ capture: 'details', policy: 'relay' });
    try {
      await app.press({ testID: 'save' });
      const row = await net.wait({ since: cursor, method: 'PATCH', url: '/tasks/101' });
      const payload = await net.get(row.ref, { section: 'request', select: '/important' });
      const response = await net.get(row.ref, {
        section: 'response', select: row.status === 422 ? '/error' : '/important', timeoutMs: 3000,
      });
      const site = await net.get(row.ref, { include: ['initiator'] });
      return { row, payload, response, site };
    } finally {
      await net.stop(id);
      await net.clear({ details: true });
    }
  } finally {
    await app.close();
  }
}
```

Paginate list with `--since` while hasMore is true. A URL filter matches the allowed representation. Waterfall spans XHR send through loadend and excludes transport phase details. Inspect dropped events before interpreting counts.

Capture defaults to 60 seconds with a 300-second maximum. Stopped data remains available for up to 300 seconds. Limits are 100 rows, 2 MiB of history, 64 KiB per source body in each direction and a 4 KiB preview. Ordinary `network clear` clears only metadata. Another context cannot take ownership. Without a binding, closing the SDK client loses its recording. See [detailed verification](../packages/client/skills/network.md).

### Did this press start the request?

A cursor gives a time boundary. A background refresh can cross it too. For an Embedded Debug target, first check the installed route grants and the live sources in `status.networkInspector.extensions`. Use the [typed example](../packages/client/README.md#read-a-traced-request-from-embedded-debug) to request correlation and transport before one save. Ordinary details still work without these extensions.

1. Keep the action result. An `actionId` identifies the issued action. Filter the capture by that ID and check each matching request. A direct match requires both a verified programmatic press reaching its actual handler and that handler synchronously starting the XHR. A timer, an effect or an `await` can break this chain. Never assign the nearest request to fill a gap.
2. Check the matching row's `ref`, source and permitted fields. For example, the string `"false"` and the boolean `false` imply different JSON payloads. A second deliberate save gets a separate action. A redirect or retry inside the native operation can produce several exchanges for one XHR.
3. Read `correlation` on that ref. A direct send-to-loadend edge identifies the same XHR attempt. A subsequent React commit can be temporally related even when an unrelated state update caused it. Inspect the form before the action and verify the resulting error or persisted task separately. No commit observation means the recording cannot answer that part.
4. Check for pending, partial, unavailable, interrupted or denied sections and inspect their reasons. Read pending details again within the recording's lifetime. Keep gaps visible. A forbidden or unverified intermediate route can leave only the initial authorized send. An empty filtered page with loss cannot establish absence.

The press reply can arrive while the handler is still pending. If `handlerDelivered` is `unknown`, keep the original action ID and wait for evidence on the same recording. Check the effect before deciding whether another action is appropriate. A failed exchange and a successful retry can belong to one XHR. Use an independent server record to count accepted writes.

### Where did the time go?

Start with the XHR duration. Select `transport` for a breakdown when the bound Debug target advertises the relevant measures. Inspect the source, clock, endpoints, quality and unit on each interval. Do not subtract native timestamps from JS timestamps.

| Question | What the measurement supports |
| --- | --- |
| Was a connection established? | Check DNS and connect per attempt. TLS sits inside connect. Adding both double counts the handshake. Connection time outside TLS can include work beyond TCP. |
| Did the client wait for a response? | OkHttp `waitForHeaders` ends at the response headers callback. URLSession `waitForResponse` ends at response start. Both approximate waiting. Neither isolates server CPU or exact wire TTFB. |
| Was the body slow? | OkHttp `bodyRead` follows body consumption. URLSession `response` spans response start through response end. Delayed consumption and compression can change the interpretation. |
| How large was it? | Compare the same byte counter and direction. Decoded content, encoded body, headers and projected JSON sizes measure different things. |
| Why are phases missing? | A cache hit or a reused HTTP/2 connection can skip setup work. Unknown phases stay unknown. Do not fill them with zeros or charge one handshake to several streams. |

Elapsed intervals can overlap. Inspect parallel connection attempts, reuse, cache status and transaction order before attributing a delay. A missing native association leaves the XHR duration useful on its own.

Transport keeps up to 32 outstanding attempts per capture. At capacity, a new send can collect completed observations before requesting a slot. If all slots are still busy, the app request continues without native measurements. Count the XHR rows and the rows with transport transactions separately. A full XHR list can have gaps in native coverage.

Recording changes the timing of the code you measure. Compare the same workload with recording off and, when possible, with a separate build without RNBox. Time synchronous `send()`, the interval through `loadend`, and the next UI update separately. With concurrent requests a slower `send()` can spread out request starts and make individual XHR durations look shorter.

For URLSession, reuse comes from the individual transaction. For OkHttp, `reused` requires the same connection object in two consecutive, fully observed successful exchanges under one route rule, method, protocol and capture. The earlier measurement must have reached the native output before the next request starts. Interleaved requests and retries can leave reuse unknown even on a warm connection. Missing setup events alone never establish reuse.

A redirect can remove permission to report the entire chain. The Android adapter conservatively withholds even an in-scope redirect. URLSession checks each reported transaction against the original route rule. A missing observation or an unknown exchange type cannot establish a retry. Confirm the number of accepted writes independently before repeating a mutation.
