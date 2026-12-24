---
title: CLI reference
description: Select an app, read JSON responses and run common operations.
---

Run `rnbox --version` or `rnbox -v` to print the installed CLI version. This works without Metro or a running app.

Run app commands from the application directory after [setup](/docs/install/). Use `--target <id>` for a live target or `--session <name>` for a Hosted runtime when selection is ambiguous.

| Command | Purpose |
| --- | --- |
| `rnbox status --json` | Inspect connection, identity, network coverage and capabilities |
| `rnbox inspect --json` | Read [mounted nodes](/docs/native/) |
| `rnbox react [--test-id ID]` | Inspect [React components](/docs/react/) |
| `rnbox owners --test-id ID` | Find the [owner chain](/docs/jsx/) |
| `rnbox press --test-id ID` | Invoke an app action |
| `rnbox fill --test-id ID --stdin` | Supply synthetic input |
| `rnbox wait --test-id ID` | Wait for a matching snapshot |
| `rnbox network [read\|clear]` | Read or clear the observed network history |
| `rnbox logs` or `rnbox errors` | Read a page of runtime events |
| `rnbox profile start`, `read`, `stop` | Control a React recording |
| `rnbox skills --json` | List available instruction topics and read update advice |
| `rnbox updates [--connected] --json` | Check package versions and optionally the live protocol |

Square brackets denote optional arguments. For `fill` choose either `--stdin` or `--text VALUE`. For `wait`, use `--value VALUE` for inputs, `--text TEXT` for text or `--absent` by itself. A timeout budget of `--timeout-ms 5000` limits the operation. Discovery and stdin have separate budgets.

## Check for updates

RNBox reads [stable release metadata](https://rnbox.dev/updates/stable.json) and compares versions locally. The catalog, Embedded status, Hosted start and session creation can refresh the cache in the background. A successful check is cached for a day. The request includes no project details or installed versions. Set `RNBOX_NO_UPDATE_CHECK=1` to disable all checks.

If `result.updates.state` is `pending` in the catalog, run `rnbox updates --json` once outside measurements. Use `--connected` to check the active target protocol. Only fresh metadata can tell you whether updates are available. RNBox never installs updates automatically.

## Interpret a response

Add `--json` for a single document. On success read `result`. Check `result.connected` for status. On failure inspect `code`, `outcome` and `hint`. An unknown outcome means a write may have happened.

Exit codes for application commands are 0 for success, 1 for runtime failure and 2 for invalid arguments. See [recovery steps](/docs/troubleshooting/) before retrying.

For setup use `rnbox skills install`. Use `rnbox skills sessions` for [Hosted lifecycle commands](/docs/sessions/).
