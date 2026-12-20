---
title: Native views
description: Find controls and inspect a snapshot of the current screen.
---

Open the editor and check the `inspect` capability. Use this first when you do not know which controls are mounted.

## Ask your agent

> List the inputs in this editor and tell me which one has the title test ID.

## CLI

```sh
rnbox inspect --json
```

## TypeScript

Run this inside the [connected client example](/docs/typescript/).

```ts
const { nodes } = await app.inspect();
const matches = nodes.filter(n => n.testID === 'title');
console.log(matches.map(n => [n.type, n.visibility]));
```

## Read the result

Look for one matching node in `result.nodes`. Relay uses `title` and `notes` for separate fields. A node can include a reference, native type, enabled evidence and visibility.

Unknown visibility cannot establish that a physical tap will land. Text may be omitted. After a reload, take a new snapshot before using a reference. Next, [locate the JSX](/docs/jsx/).
