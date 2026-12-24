---
title: Capabilities and configuration
description: Check live operations and select the intended target.
---

Check `rnbox status --json`. Read `result.capabilities` and `result.limitations` for technical support in the current runtime. Availability may change as the app mounts or reloads.

| Task | Operations to check |
| --- | --- |
| Read a screen or wait for a condition | `inspect` |
| Tap a control or enter a value | `press` or `fill` |
| Map a view to source | `owners` |
| Inspect component state | `react` |
| Read HTTP activity | `network` |
| Read runtime events | `logs` or `errors` |
| Record commits | `profile` |

## Choose one app

A single live target connects automatically. If status reports several candidates, match the app and platform and use the intended ID with each command. For example, replace the placeholder with a current ID.

```sh
rnbox status --target "$TARGET" --json
```

For a named Hosted session use `rnbox status --session A`. To pin a target across processes, use an optional [binding](/docs/typescript/). Stop on a lost binding. Embedded can show ordinary text. Protected inputs remain unavailable. Work with synthetic data and keep output private.
