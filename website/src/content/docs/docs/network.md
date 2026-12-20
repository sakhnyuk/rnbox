---
title: Network requests
description: Diagnose an HTTP failure using the XHR journal.
---

Open the edited task in Relay. Read the journal before and after one save. Use a controlled test endpoint. The example requires `network` and `press`.

## Ask your agent

> Check whether Save reached the server. Compare the HTTP status of each attempt before recommending a retry.

## CLI

```sh
rnbox network --json
rnbox press --test-id save --json
rnbox network --json
```

## TypeScript

Run this inside the [connected client example](/docs/typescript/).

```ts
const before = await app.network();
await app.press({ testID: 'save' });
const after = await app.network();
const seen = new Set(before.requests.map(r => r.id));
console.log(after.requests.filter(r => !seen.has(r.id)));
console.log(after.pendingRequests, after.dropped);
```

## Read the result

If the request is still pending, read the journal again without pressing Save. Compare IDs in the same runtime, method, status, state and available duration. In Relay’s fail-once fixture, editing the selected task returns `PATCH 503` and a deliberate retry returns `PATCH 200`.

RNBox observes XHR, including fetch routed through XHR. Raw URLs, headers and bodies are excluded. Native clients and WebSockets can be absent. A missing entry cannot prove that no request occurred. Confirm the saved state separately.

## Link a save to a request

A new XHR after Save could also be a background refresh. For a bound Embedded Debug v4 target, check which extensions the installed route allows and which sources are ready. Request them explicitly when starting a details capture. Without them the journal still supplies timing and status.

- **Correlation** can link a programmatic press to its handler and an XHR sent synchronously from that handler. Keep the returned action ID and filter by it. The ID alone cannot prove delivery. A timer or an asynchronous continuation can leave a gap.
- **Transport** describes confirmed native exchanges. Inspect the wait and response intervals separately. TLS is part of connection time. A reused connection may skip DNS and TLS, and multiple HTTP/2 streams can share one connection.

Read the selected details on the same request reference. If a section is pending, read it again without repeating Save. A React commit after the response provides ordering evidence. [Verify the form or persisted task](/docs/verify/) before drawing a conclusion about the change.

For a new attempt, use this procedure **instead of** the earlier Save example. It assumes an installed policy named `relay` whose PATCH rule grants `"extensions": ["correlation", "transport"]`. Check `rnbox status --json` for both ready sources. The correlation example also requires `inspect` and `react`.

1. Run `rnbox network start --capture details --policy relay --extensions correlation,transport --json` and keep the returned cursor.
2. Run `rnbox press --test-id save --json` once. If the result contains an `actionId`, use it with `rnbox network wait --since "$cursor" --action "$actionId" --json`. If there is no match, check the unfiltered list for missing evidence and background requests.
3. For a matching reference, run `rnbox network get "$ref" --correlation --transport --timing --json`. Check each edge and each native transaction. An XHR can span several native exchanges. A gap or a partial result limits what you can conclude about the wait.
4. Stop your capture with `rnbox network stop` and clear it with `rnbox network clear --details` even when the check fails. Verify the task separately before considering another save.
