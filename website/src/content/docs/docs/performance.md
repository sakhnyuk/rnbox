---
title: React profiling
description: Record commits around one action and qualify the result.
---

Use a fresh editor with approved synthetic text. Check `profile`, `fill` and `inspect`. Keep the same target and binding throughout the recording.

## Ask your agent

> Profile one title edit, report missing samples and repeat under the same conditions after the fix.

## CLI

```sh
rnbox profile start --json
printf '%s' 'My draft' | rnbox fill --test-id title --stdin --json
rnbox wait --test-id title --value 'My draft' --json
rnbox profile read --json
rnbox profile stop --json
```

## TypeScript

Run this inside the [connected client example](/docs/typescript/).

```ts
const expected = await app.status();
await app.profile('start', { expected });
try {
  await app.fill({ testID: 'title' }, 'My draft');
  await app.wait({ testID: 'title', value: 'My draft' });
} finally {
  const profile = await app.profile('stop');
  console.log(profile.commits, profile.dropped, profile.omitted);
}
```

## Read the result

Check `timing`, `reason`, coverage and available samples before naming a component. Save a fixed observation window after the action to capture recurring updates. Repeat from the same baseline. Warm up and alternate recorded runs with unrecorded controls when comparing timing.

The [Performance demo](/?demo=performance#demo) uses synthetic counts. Relay typing runs had missing component data. Commit counts alone cannot establish FPS, a speedup or the cause of a loop. Embedded recordings are limited to 60 seconds. Restart after a reload.
