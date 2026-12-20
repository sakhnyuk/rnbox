---
title: Troubleshooting
description: Recover from ambiguous targets, stale references and unknown outcomes.
---

Start with `rnbox status --json` in the intended app directory. Compare the returned identity and capabilities with the project skill before issuing another action.

| Code | Next step |
| --- | --- |
| `NO_TARGET` | Check the working directory, installation and running session. |
| `AMBIGUOUS_TARGET` | Review candidates. Choose `--target` or `--session` explicitly. |
| `CONTEXT_REQUIRED` or `CONTEXT_LOST` | Restore the original `RNBOX_CONTEXT` or deliberately bind the same target again. |
| `STALE_TARGET` | Confirm the installation ID and reconnect. |
| `STALE_REF` | Read a new snapshot and locate the element again. |
| `UNSUPPORTED` | Review live capabilities, limitations and installation policy. |
| `AMBIGUOUS_COMMAND` | A session name matches a mode. Pass an explicit target or session. |
| `PLAN_CHANGED` | Read a new plan and review the changed files before applying. |

## A write timed out

On `TIMEOUT`, `DISCONNECTED` or an unknown outcome, inspect the app and relevant journals. Determine whether the effect already occurred before repeating a save or submission.

## The UI looks wrong

A matching node can be hidden or covered. Wait for a stable screen, inspect visibility and check the device. On iOS bring the app to the foreground if the bridge reports `NO_ROOT`. After a reload, start a new profile and discard old references.
