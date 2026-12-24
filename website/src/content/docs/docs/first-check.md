---
title: Your first check
description: Confirm a live target and locate a mounted field.
---

Start in the app directory with a running Debug build and the [installed CLI](/docs/install/). You can perform the first two steps without changing app state.

## Confirm the target

```sh
rnbox status --json
```

Check `result.connected`, `result.targetId` and `result.capabilities.inspect`. If the target is ambiguous, [select it explicitly](/docs/capabilities/). Stop if the expected app is disconnected.

## Read the screen

```sh
rnbox inspect --json
```

Look through `result.nodes` for a stable `testID`. Relay’s list has a create button with `testID="create"`. If your screen has no matching ID, pick a control you recognize or add a stable test ID in JSX.

## Open the editor

On a fresh Relay list with press and inspection available, run the following once.

```sh
rnbox press --test-id create --json
rnbox wait --test-id title --timeout-ms 5000 --json
rnbox owners --test-id title --json
```

The wait confirms that the title field appeared. The last call requires `owners`. Look for `TextInput` and `Editor` in the returned chain. The editor stays open. Continue with [source lookup](/docs/jsx/) or [input and verification](/docs/actions/).

If the wait times out, read the current screen before pressing again.
