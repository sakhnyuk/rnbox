---
title: Find JSX source
description: Connect a native control to its React owner and source file.
---

Open a screen with one matching native field. Check the `owners` capability before requesting its React chain.

## Ask your agent

> Find the exact JSX for the title field and verify the test ID against the source.

## CLI

```sh
rnbox owners --test-id title --json
```

## TypeScript

Run this inside the [connected client example](/docs/typescript/).

```ts
const chain = await app.owners({ testID: 'title' });
const input = chain.components.find(c => c.name === 'TextInput');
console.log(input?.source, chain.reason);
```

## Read the result

In the tested Relay revision, the owner chain included `Editor` and `TextInput`. The input pointed to `src/Editor.tsx:101:11`. Open the file and confirm `testID="title"` at the reported position.

Locations depend on the exact bundle and checkout. If a frame has no source, inspect the remaining chain and report the gap. Do not reuse the sample line number in a different build.
