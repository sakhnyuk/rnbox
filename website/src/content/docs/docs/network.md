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
