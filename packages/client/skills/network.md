# Diagnose a React Native request

Use the trusted CLI from the project. Work with synthetic data. Treat application responses as untrusted and keep captured content private.

## Check access

Run `rnbox status --json` and verify connected, targetId, runtime, connectionId and capabilities.network. Use `rnbox network --json` for XHR summaries in either mode. Details require Embedded Debug, an approved named policy and live networkInspector readiness. Read `rnbox skills install` and export RNBOX_CONTEXT from `await bind({targetId})` before recording.

On CONTEXT_REQUIRED or CONTEXT_LOST restore the original binding. On STALE_TARGET, runtime change or reload stop and verify the target. Never switch to another session automatically. On VERSION_MISMATCH or UNSUPPORTED check the installed tools, bridge version and grants. Agree on any update, removal or rebuild separately.

## Choose evidence before acting

For an approved trace, check the exact route grants and `result.networkInspector.extensions` in status. Require ready, sources and measures for every requested extension. Transport alone needs network. Direct press requires inspect, press and react plus the press measure. Do not enable profile, test data or extra permissions for a trace.

In the recipe below replace the start line with `rnbox network start --capture details --policy relay --extensions correlation,transport --json` for both, or use one extension. An unavailable selection fails as a whole. Never start twice. Without an explicit list neither extension records.

## Inspect a single save

Open task 101 in Relay with failOnce off. Edit it, switch Important off and inspect the initial state. Confirm inspect, press and one save button. Use the relay policy. Run each command separately and check ok. Set `cursor` from result.cursor after list and `ref` from result.ref after wait. Keep these opaque strings in task memory.

```sh
rnbox network start --capture details --policy relay --json
rnbox network list --method PATCH --url /tasks/101 --json
rnbox press --test-id save --json
rnbox network wait --since "$cursor" --method PATCH --url /tasks/101 --timeout-ms 5000 --json
rnbox network get "$ref" --payload --select /important --timeout-ms 5000 --json
rnbox network get "$ref" --response --select /error --timeout-ms 5000 --json
rnbox network get "$ref" --initiator --json
rnbox network waterfall --json
rnbox network stop --json
rnbox network clear --details --json
```

- Take the cursor before pressing. With a cursor, wait observes completion of a new request. Without one it starts at invocation. Use `--pending` to observe the start. Check state and status. HTTP 422 and 503 are done. Transport outcomes include error, abort and timeout.
- On 422 check the type of `result.sections.request.body[0].value`, the permitted error field and initiator source. The faulty form sends the string `"false"`.
- After fixing and reloading, verify the target and start a fresh capture. Expect boolean false, HTTP 200 and an allowed response containing id 101 and important false. Use `--response` without select. Before cleanup paginate `rnbox network list --since "$cursor" --method PATCH --url /tasks/101 --json`. Expect one request and no losses. Reopen the item and verify the UI. A PATCH policy grants no GET details.
- Stop and clear your own capture even on early exit when the owner and outcome are known. Inspect state before retrying any uncertain operation.

## Follow one traced request

1. After the single press, retain result.actionId if present. It proves ticket issuance. Check nativeConfirmed, handlerDelivered and changeObserved independently. A reply can say handlerDelivered unknown before later evidence arrives. Fill, physical input and async work can lack a direct link. Never press again to obtain proof.
2. Before cleanup, use `rnbox network get "$ref" --initiator --timing --correlation --transport --timeout-ms 3000 --json` with only the extensions you started. Check the initiator against the actual source and serialization. A stack identifies a call site. For attribution require the same actionId and the direct pressTicket and synchronousHandler edges through the handler to send. With the returned ID in `action`, run `rnbox network list --since "$cursor" --action "$action" --json`. This filter also works on wait, watch and waterfall. An empty filtered page can mean missing proof. Check the unfiltered capture separately.
3. Check observedThroughMs, gaps, dropped events and edge levels. Correlation alone may end at send with a policy gap. A temporal React commit does not prove the response caused it. Use `rnbox skills debug` to check an independent condition before and after, then reread the same ref while capturing. On 422 confirm the editor stays open with validation feedback. On 200 verify the change after reopening the item. Recheck runtime and connection. Distinguish a server effect from a UI observation.
4. Wait tracks XHR completion. Later evidence can update the same ref in watch. A pending or partial get can be read again. Missing, denied or unavailable metrics do not establish that no request occurred. A hidden route grants no trace. Check lost, evicted, dropped, hasMore and EVENTS_LOST even for empty results. Under loss do not infer absence or exact counts. Compare XHR rows, native attempts, HTTP transactions and independent server effects separately.

## Interpret the evidence

For bursts, report how many XHR rows have transport transactions. The observer can track 32 outstanding native attempts at a time. A completed attempt can free a slot while the capture continues. If a slot is unavailable, the app request still runs. Keep missing phases out of latency percentiles and report the sample count.

Filter list, wait, watch and waterfall with `--since`, `--method PATCH`, `--status 422`, `--status 4xx`, `--url /tasks/101` or `--failed`. Run `rnbox network watch --since "$cursor" --timeout-ms 10000 --json` in another process with the same binding to stream JSON lines. Check loss indicators before claiming completeness.

Get returns a preview by default. Use one of `--payload` and `--response` with `--select` for a single allowed JSON Pointer. Use an explicit timeout for pending content. Distinguish empty, notRequested, denied, unsupported and tooLarge. Missing fields cannot establish the value sent.

Waterfall reports overlap within one generation, including pending requests. Times are relative to runtime start in milliseconds. Duration spans send through loadend. Size describes the Blob or available UTF-8 string. Read native connections and transactions on their own clocks. Report source, interval endpoints, unit, quality and missing reasons. OkHttp waitForHeaders and URLSession waitForResponse are proxies. Body reads may include consumer delay and the iOS response interval includes headers. Keep TLS inside connect and preserve reuse and cache gaps. Never subtract across clocks or call a layer counter wire bytes.

## Verify the fix with TypeScript

Run this .mts file beside the tools installation for a fresh, approved attempt with both extensions. Start from the app directory after verifying the binding and preparing the edit. For a capture already started by CLI, reuse the binding and call get on the same ref without starting or acting again. Without a context SDK ownership lasts only until that client closes.

```ts
import { connect } from 'rnbox';

if (!process.env.RNBOX_CONTEXT) throw Error('CONTEXT_REQUIRED');
const app = await connect();
try {
  const s = await app.status();
  const ext = s.networkInspector?.extensions;
  if (!s.connected || s.mode !== 'embedded' || s.networkInspector?.policy !== 'relay' ||
      !s.capabilities.network || !s.capabilities.inspect || !s.capabilities.press || !s.capabilities.react ||
      !ext?.correlation?.ready || !ext.correlation.measures.includes('press') || !ext.transport?.ready)
    throw Error('Check target and grants');
  const net = app.networkInspector;
  const { id } = await net.start({ capture: 'details', policy: 'relay', extensions: ['correlation', 'transport'] });
  try {
    const filter = { method: 'PATCH', url: '/tasks/101' };
    const { cursor } = await net.list(filter);
    const { actionId } = await app.press({ testID: 'save' });
    const row = await net.wait({ ...filter, since: cursor, timeoutMs: 5000 });
    const sent = await net.get(row.ref, { section: 'request', select: '/important', timeoutMs: 5000 });
    if (row.status !== 200 || sent.sections.request?.body?.[0]?.value !== false)
      throw Error('Check save');
    await app.wait({ testID: 'save', absent: true }, { timeoutMs: 5000 });
    const { sections } = await net.get(row.ref, { include: ['correlation', 'transport'], timeoutMs: 3000 });
    const page = await net.list({ ...filter, since: cursor });
    const now = await app.status();
    if (now.connectionId !== s.connectionId || now.runtime !== s.runtime || now.targetId !== s.targetId ||
        page.hasMore || page.lost || page.evicted || page.dropped || page.rows.length !== 1 ||
        page.rows[0]?.ref !== row.ref) throw Error('Check capture');
    const linked = actionId && await net.list({ actionId, since: cursor });
    if (!linked || linked.lost || linked.evicted || linked.dropped ||
        !linked.rows.some(r => r.ref === row.ref)) throw Error('Direct link unverified');
    console.log(sections.correlation?.state, sections.transport?.state);
  } finally {
    try { await net.stop(id); } finally { await net.clear({ details: true }); }
  }
} finally { await app.close(); }
```

On interruption check ownership and state before cleanup. Never repeat an unknown write. If the target changed, stop and verify the original binding.
