---
title: TypeScript client
description: Run typed checks outside the application runtime.
---

Save `check.mts` in the app root, outside the mobile bundle. Run `node check.mts` with Node 26 or newer. The other guides assume an open `app` inside the same `try` block.

```ts
import { connect } from 'rnbox';

const app = await connect();
try {
  const status = await app.status();
  if (!status.capabilities.inspect) throw Error('UNSUPPORTED');
  const snapshot = await app.inspect();
  console.log(snapshot.nodes.map(node => node.testID));
} finally {
  await app.close();
}
```

## Select a target

Use `connect({ targetId })` or `connect({ session: 'A' })` to select a known target. To optionally pin a target across processes, call `bind({ targetId })` once and pass its result as `RNBOX_CONTEXT` to each process.

## Read and act

`app.inspect()` returns a snapshot. Use a stable `{ testID }` or a current node reference for `press`, `fill` and `owners`. Use `wait` for one condition and `waitFor` for a predicate over one snapshot. Pass `{ timeoutMs: 5000 }` as the final options argument where available.

Use `@rnbox/test` for [joint assertions](/docs/verify/) and `@rnbox/performance` for repeated measurements. Hosted window operations use the separate [Client API](/docs/screenshots/).
