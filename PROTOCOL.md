# Hosted session protocol v1

The [wire schemas](src/protocol.ts) define the contract. The [session fixture](examples/session.jsonl) begins with a greeting followed by request and reply pairs. Tests replay it through the [session model](src/sessions.ts).

## Embedded network inspection

Embedded uses a [separate bridge](packages/client/src/embedded.ts). Every Embedded installation uses protocol 5. The listener and app must agree on the protocol before exchanging commands. A mismatch returns `VERSION_MISMATCH` without a downgrade. Hosted uses its own protocol. Both modes support reading and clearing network metadata when the target grants network access.

Detail capture requires `policy.networkInspector`, the network operation and `networkInspector` in the live hello. Verify the target's status. Protocol version alone grants no access.

The listener verifies ownership before sending [network commands](packages/client/src/network-wire.ts) with `op: "networkInspector"`, captureId and generation. The app applies field selection and size limits. Replies are limited to 256 KiB in UTF-8. Verify any unknown write outcome before acting again.

Start, list, get, stop and clear operate on a capture. List returns up to 25 rows per call. Head fixes a boundary, snapshot orders by start time and changes uses change order. Preserve through during pagination. The [client](packages/client/src/network-client.ts) filters the allowed representation, waits, watches and computes overlaps. Replacing a capture invalidates references and cursors.

### Optional trace extensions

Each route grants only the extensions in its `extensions` list. Omitting the list grants neither extension. The listener checks the installed policy, authenticated peer and current owner. The live hello describes each configured extension with either a refusal reason or its available sources and measures. A missing inspector grants nothing. A start requests an explicit subset of ready extensions. An unsupported request fails as a whole. Omitting the list starts ordinary details.

| Extension | Required evidence | Limits per XHR |
| --- | --- | --- |
| `correlation` | Direct programmatic press requires inspect, press, react, verified Fabric delivery and a synchronous send from the handler. | 32 nodes, 48 edges and gaps combined |
| `transport` | The native module must associate the exact attempt with its Call or task and verify the complete route. Network access alone can suffice. | 8 connections, 8 transactions, 64 marks |

A ticketed press carries a one-use nonce, action ID, remaining budget, capture ID and generation on the private bridge. Ordinary actions retain the original frame. Only the issuing session can confirm the action. An ID in the acknowledgement identifies an attempt. To match a row the [evidence graph](packages/client/src/network-trace.ts) must prove both direct edges from action to handler to send. One handler can send multiple requests. The SDK checks authorized details while scanning pages. A change must match the exact row revision. A lost detail breaks the scan with `EVENTS_LOST`. Summaries and cursors contain no action ID.

Select the extensions explicitly on `get`. A later observation updates the existing row. A pending section at the read deadline can be returned as pending. A policy gap may retain authorized evidence through send while withholding the entire transport and all response-dependent observations. Never infer a redirect destination from a gap.

JS events use one performance clock. Each native interval identifies its own source, clock, endpoints and quality. TLS is contained in connect. Keep connection attempts separate from exchanges. Reuse and cache hits can leave phases unobserved. Compare durations within their clock domains. A temporal edge to a React commit establishes order only. Check the resulting UI independently.

## Host transport

An authenticated host sends an unwrapped hello first. Platform is android or ios and defaults to android for older hosts. A server accepts one active run. Use distinct RNBOX_HOME directories for concurrent hosts. An unsupported operation returns UNSUPPORTED. See the [Android](examples/android.jsonl) and [iOS](examples/ios.jsonl) exchanges.

Generated hosts include a public buildKey of 64 lowercase SHA-256 hex digits. A server started with a platform requires the matching key and platform before replacing an active connection. Create checks project compatibility before starting Metro. A mismatch returns HOST_ERROR with rejected outcome. Manual servers can accept a legacy greeting without a key.

The server listens on a free loopback port. The private `rnbox://connect?port=<port>&token=<64 hex>` URI carries a 32-byte random token valid for the server lifetime. The host connects to `ws://<address>:<port>/host` with bearer authorization. Browser origins are rejected. Replacement requires a valid hello with a fresh hostRunId. Late greetings from older connections are rejected. The server pings every 15 seconds and closes a connection missing its pong at the next check.

Use 10.0.2.2 for Android Emulator and 127.0.0.1 for iOS Simulator. The bundle URL must match `http://<address>:<port>/index.bundle?platform=<platform>&dev=true&minify=false&lazy=false` with a port from 1 through 65535. The host validates the exact address, path and parameters for its platform.

One text message carries one JSON object. The server sends `{request}` or, for create and reset, `{request, runtime: {bundleUrl, componentName}}`. The request timeout is the remaining budget in milliseconds. The host sends an unwrapped v1 response.

## Resources

Read host.sharedResources and host.resources through `rnbox session list --json` or `client.request({op: 'list'})`. Isolated guarantees separation only for the indicated API. Shared permits cross-session access. Unsupported means unavailable in this build. Unknown means insufficient evidence.

| Resource | Scope | Reset and disposal |
| --- | --- | --- |
| asyncStorage | Session memory for the AsyncStorage 2.2.0 adapter when linked | Reset copies a snapshot. A write conflict prevents replacement. Destroy or disconnect discards session data. |
| mmkv | Shared files and process registry when linked | Reopening an ID and path can reuse data across resets and launches. |
| files | App directories under OS permissions | RNBox neither rolls back nor clears files on teardown. |
| cookies | App and network client stores | Persistent cookies can survive relaunch. |
| network | App clients, pools, caches and authorization | Teardown cannot guarantee cache cleanup or cancellation of all requests. |

A missing storage module reports unsupported. MMKV subscriptions are keyed by ID across the process. Paths do not separate callbacks. Avoid multi-runtime subscriptions and hooks. Never delete an open database. Use trusted code and synthetic data.

### Resource declaration

The WebSocket upgrade can include one header of up to 256 bytes. Version 1 lists each of the five names once in any order.

```http
X-RNBox-Resources: 1;asyncStorage=isolated;mmkv=shared;files=shared;cookies=shared;network=shared
```

The server checks the [declaration](src/resource-protocol.ts) against the same socket's hello before replacing the active run. With a missing header or unknown version, sharedResources entries become shared and the remainder unknown.

### Required isolation

```sh
rnbox session create A --project . --require-isolated asyncStorage --json
rnbox session reset A --require-isolated asyncStorage,mmkv --json
```

Use a single nonempty, duplicate-free list or `requireIsolated: ['asyncStorage']` in the SDK. Only isolated satisfies a requirement. A shared MMKV causes the second example to fail. Review error.resources. The SDK checks list before explicit requirements on older servers. The server commits requirements on host success. Reset retains existing requirements and adds any new ones.

## Addressing and execution

Each command has version, hostRunId, requestId, op, timeoutMs, sessionId and generation. Request IDs are unique within a run. Replies echo the identifying fields. The server resolves a name once per command.

- Create uses a free ID and its next generation, starting at 1. Reusing a destroyed ID advances its generation.
- Reset replies with the old generation and nextGeneration one higher. The model preserves the name and window ownership and clears references. Earlier addresses become stale.
- Inspect returns a source, positive revision and flat nodes with unique IDs and visibility. Tree changes advance the revision. Never use a partial tree to infer uniqueness.
- Show and hide block concurrent reset or destroy of that session with SESSION_BUSY. A conflicting owner can cause WINDOW_BUSY.

Press and fill accept a reference or testID. Resolve a unique node against a current tree. The native host rechecks the mounted view on the main thread before acting. Wait repeats inspect on the server. A route condition requests React information and checks the exact route.

### Model lifecycle

1. `enqueue(input)` validates structure, capabilities, address and references before registering work.
2. `dispatch(requestId)` rechecks the deadline and address immediately before execution. The host must validate again at execution.
3. `receive(reply, onRetire?)` applies a matching reply once. An older inspect revision yields STALE_TREE without replacing current state. Ignore foreign, duplicate and retired replies.
4. `expire()` delivers outstanding timeouts. Queued commands invalidated by a generation change return STALE_SESSION once on dispatch or expiry.
5. `cancel(requestId, reason)` returns HOST_ERROR with rejected outcome before dispatch or unknown after dispatch. Repeated cancellation has no effect.

Action results report method and independent yes, no or unknown values for handlerDelivered, changeObserved and nativeConfirmed. An unknown create, reset or destroy blocks that ID until a fresh host run. Unknown show, hide or destruction of the window owner blocks window changes across sessions. List reflects the last confirmed state. Never replay uncertain actions automatically.

## React and recording

| Request | Result |
| --- | --- |
| inspect with react enabled | Enriched tree |
| react with optional ref and component | React tree or owner chain |
| profile start, read or stop | React recording summary |
| network read or clear | XHR metadata |
| trace start, read or stop with recordingId and actionId | Trace events and profile |
| back | Action result |

The host sends Hermes up to 512 distinct positive Fabric tags for owners. The result includes owners, commitSeq, omitted and an optional route. React lookup uses a validated tag and optional exact component name. Begin and end action share actionId and kind. Press and fill require a tag. Back omits it. See [JS frames](examples/devtools-js.jsonl).

The local trace command brackets one action and can wait for a condition. Inspect action delivery, conditionObserved, pending requests and lost events separately. Correlation in time alone cannot establish causation.

## Screen capture

The [screen schema](src/screen-protocol.ts) defines screenshot, frame and cancelCapture. See [Android](examples/screen-android.jsonl) and [iOS](examples/screen-ios.jsonl) fixtures.

- Screenshot requires the visible owner and a positive inspect revision. A component crop requires a complete reference from that revision and session. Success carries image and png with the matching platform, revision and element ID when applicable. Sources are pixelCopy and drawHierarchy.
- Frame confirms a stable owner frame without transferring pixels.
- CancelCapture uses a fresh requestId and the original request ID as captureId on the same address. Its acknowledgement repeats captureId.
- Temporary hide requires support and can fail before focus loss during editing, keyboard activity, modal display or transitions.

The [window queue](src/window.ts) accepts up to 64 waiting jobs per run. Recheck generation and pinning on acquisition. For a testID or full frame inspect after showing. A full reference skips lookup. Validate the address, request, platform, revision and target before accepting pixels.

Deadlines use monotonic time from enqueue. Disconnect or expiry removes waiting jobs. After capture dispatch, cancel and discard late pixels. A device lease uses a separate socket. Acquired carries leaseId, address and remaining timeoutMs. Expiry sends abort and release must use the same socket and leaseId.

One PNG slot remains reserved through local delivery or disconnect. The reply write budget is five seconds. Local requests are limited to 64 KiB and replies to 16 MiB. Clients choose output paths.

## Diagnostics

JS sends structured JSON through the optional diagnostic bridge. Omit session addresses, exception messages and console arguments. The host envelope includes version, hostRunId, sessionId, generation, requestId and diagnostic. Use the runtime's create or reset request ID. Bundle positions use one-based lines and zero-based columns. Symbolicate only against the matching bundle.

NATIVE_READY confirms mounting. REACT_COMMIT confirms a successful nonempty render. After a render failure look for HMR_APPLIED followed by a newer successful commit. A successful build clears only the corresponding worker's build failures.

Logs and errors return up to 64 entries in server arrival order. Sequence numbers start at 1. Since is exclusive and defaults to 0. Continue with nextCursor and historyId. A new daemon has a new historyId. Mismatched history or a cursor past the end yields STALE_CURSOR.

Health and diagnose use local observations. Older hosts can lack coverage. Unconfirmed renders and dropped events limit conclusions. A healthy wait excludes tree conditions and requires a current generation, confirmed rendering and no blocking failures. See the [JS](examples/diagnostics-js.jsonl) and [Metro](examples/diagnostics-metro.jsonl) examples.
