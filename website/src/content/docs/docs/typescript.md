---
title: TypeScript client
description: Run typed checks outside the application runtime.
---

Use a separate tools directory where Node can resolve `rnbox` and any matching SDK packages. Keep test code outside the app bundle. For a built source checkout, create a temporary tools directory from the application root.

```sh
runner=$(mktemp -d)
mkdir "$runner/node_modules"
ln -s "${RNBOX_SOURCE:?}" "$runner/node_modules/rnbox"
ln -s "$RNBOX_SOURCE/node_modules/@rnbox" "$runner/node_modules/@rnbox"
```

Save this as `check.mts` in the tools directory. Run `node "$runner/check.mts"` with Node 26 from the app root. The other feature guides assume an open `app` inside the same `try` block.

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

Use `connect({ targetId })` or `connect({ session: 'A' })` to select a known target. For a task spanning processes, call `bind({ targetId })` once and pass its result as `RNBOX_CONTEXT` to each process.

## Read and act

`app.inspect()` returns a snapshot. Use a stable `{ testID }` or a current node reference for `press`, `fill` and `owners`. Use `wait` for one condition and `waitFor` for a predicate over one snapshot. Pass `{ timeoutMs: 5000 }` as the final options argument where available.

Use `@rnbox/test` for [joint assertions](/docs/verify/) and `@rnbox/performance` for repeated measurements. Hosted window operations use the separate [Client API](/docs/screenshots/).
