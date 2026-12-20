---
title: Press, fill and wait
description: Invoke a handler and confirm its visible effect.
---

Start on Relay’s list with no existing draft. This example changes app state. Use approved synthetic data and check `press`, `fill` and `inspect`.

## Ask your agent

> Open a new draft, type a synthetic title and verify that the title field accepted it.

## CLI

```sh
rnbox press --test-id create --json
rnbox wait --test-id title --json
printf '%s' 'My draft' | rnbox fill --test-id title --stdin --json
rnbox wait --test-id title --value 'My draft' --json
```

## TypeScript

Run this inside the [connected client example](/docs/typescript/).

```ts
await app.press({ testID: 'create' });
await app.wait({ testID: 'title' });
await app.fill({ testID: 'title' }, 'My draft');
await app.wait({ testID: 'title', value: 'My draft' });
```

## Read the result

The final snapshot must contain the expected value. Action results separately report handler delivery, observed change and native confirmation. Each can be unknown.

Use either CLI or TypeScript from the same starting state. Stdin includes trailing newlines. A programmatic action cannot verify keyboard behavior, physical touch or system dialogs. After a timeout, inspect state before retrying.
