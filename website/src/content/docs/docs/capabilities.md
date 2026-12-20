---
title: Capabilities and configuration
description: Choose operations and bind the intended target.
---

An installation sets the maximum permitted operations. Actual availability can change with the connected runtime. Read `rnbox status --json` and consult `result.capabilities` and `result.limitations` before acting.

| Task | Operations to check |
| --- | --- |
| Read a screen or wait for a condition | `inspect` |
| Tap a control or enter a value | `press` or `fill` |
| Map a view to source | `owners` |
| Inspect component state | `react` |
| Read HTTP activity | `network` |
| Read runtime events | `logs` or `errors` |
| Record commits | `profile` |

## Preview a change

From an unmodified supported project, choose a free port and request a plan. This example targets Android.

```sh
rnbox embedded plan --platform android --operations press,fill,wait,owners --port 18473 --json
```

Check prerequisites, reasons, files, policy and digest. The planner accepts `wait` as a task requirement. Snapshot reads require inspection at runtime. Apply only the reviewed plan through the [install workflow](/docs/install/).

## Choose one app

```sh
rnbox status --target "$TARGET" --json
rnbox status --session A --json
```

These are alternatives. For a multi-process task share one [binding](/docs/typescript/) through `RNBOX_CONTEXT`. A lost binding requires recovery. Never redirect a pending write to another app.

Text access starts disabled. Use `--test-data` only with explicit permission for synthetic data. A context can restrict that permission. Protected fields remain unavailable.
