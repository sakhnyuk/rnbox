---
title: Troubleshooting
description: Recover from ambiguous targets, stale references and unknown outcomes.
---

Start with `rnbox status --json` in the intended app directory. Compare the returned identity and capabilities with the intended app before issuing another action.

| Code | Next step |
| --- | --- |
| `NO_TARGET` | Check the working directory, local Metro, Debug bundle origin and foreground app. |
| `AMBIGUOUS_TARGET` | Review candidates. Choose `--target` or `--session` explicitly. |
| `CONTEXT_LOST` | Restore the original `RNBOX_CONTEXT` or deliberately bind the same target again. |
| `STALE_TARGET` | Confirm the current target ID and reconnect. |
| `STALE_REF` | Read a new snapshot and locate the element again. |
| `UNSUPPORTED` | Review live capabilities, limitations and mounted surface. |
| `AMBIGUOUS_COMMAND` | A session name matches a mode. Pass an explicit target or session. |

## A write timed out

On `TIMEOUT`, `DISCONNECTED` or an unknown outcome, inspect the app and relevant journals. Determine whether the effect already occurred before repeating a save or submission.

## The UI looks wrong

A matching node can be hidden or covered. Wait for a stable screen, inspect visibility and check the device. On iOS bring the app to the foreground if the bridge reports `NO_ROOT`. After a reload, start a new profile and discard old references.

## iOS build recovery

With RN 0.88.2, CocoaPods and Xcode 27.3, a dependency change followed by pod install after a Release build can leave stale React Native binaries when configuration stamps disappear. If Debug then fails on undefined Sealable symbols, try an ordinary Release build followed by Debug with the same dependencies. This also occurred without RNBox. Leave generated Pods and upstream scripts intact.
