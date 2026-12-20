---
title: React components
description: Read a component snapshot and inspect available changes.
---

Use `react` to read a component snapshot. Start with the whole tree or narrow the query to a known test ID.

## Ask your agent

> Find the component for the title input. Report only the props and changes the runtime exposes.

## CLI

```sh
rnbox react --json
rnbox react --test-id title --json
```

## TypeScript

Run this inside the [connected client example](/docs/typescript/).

```ts
const tree = await app.react({ testID: 'title' });
for (const node of tree.components) {
  console.log(node.id, node.parentId, node.name, node.changes);
}
console.log(tree.omitted, tree.reason);
```

## Read the result

Use `id` and `parentId` to follow component relationships. A node can expose a Fabric tag, source, props, styles, hooks, context and changes. Check `commitSeq` before comparing snapshots.

An initial baseline has no earlier comparison. Missing fields and omitted nodes limit what you can conclude. For the JSX that created a native control, use [owners](/docs/jsx/).
