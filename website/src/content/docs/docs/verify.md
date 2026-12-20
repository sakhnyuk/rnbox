---
title: Verify a fix
description: Assert multiple conditions in a single snapshot.
---

Start on a fresh Relay list. Use synthetic text with permission. The expected result is a new draft with both its exact title and a reset button.

## Ask your agent

> Reproduce the missing reset button, locate the owner, then repeat the same test after fixing the code.

## CLI

```sh
rnbox press --test-id create --json
rnbox wait --test-id title --json
rnbox fill --test-id title --text 'My draft' --json
rnbox wait --test-id title --value 'My draft' --json
rnbox wait --test-id discard --json
```

## TypeScript

Run this inside the [connected client example](/docs/typescript/).

```ts
await app.press({ testID: 'create' });
await app.wait({ testID: 'title' });
await app.fill({ testID: 'title' }, 'My draft');
const result = await app.waitFor(({ nodes }) =>
  nodes.some(n => n.testID === 'title' && n.value === 'My draft') &&
  nodes.some(n => n.testID === 'discard')
);
console.log(result.revision);
```

## Read the result

The separate CLI waits can pass on different snapshots. The TypeScript predicate requires both conditions at once. For unique matches and per-condition diagnostics, use `createTest(app).wait([{testID: 'title', value: 'My draft'}, {testID: 'discard'}])` from `@rnbox/test`.

In the controlled defect, the title matched but the reset button was absent. Restore the initial screen before repeating the test. Report any ambiguous matches and timeouts separately from confirmed failures.
