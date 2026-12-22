# Instructions for coding agents

The project skill points agents to topics shipped with the installed packages. Replacing an SDK updates its instructions independently of native permissions.

## Use a trusted CLI

Follow [npm setup](EMBEDDED-SETUP.md#check-the-project) and point `RNBOX_SOURCE` at the absolute path to the tools installation's `node_modules/rnbox`. For a source build run `npm ci && npm run build` there with Node 26 and npm 11. Avoid arbitrary project executables and npx downloads. From the app directory run

```sh
rnbox() { node "${RNBOX_SOURCE:?}/bin/rnbox" "$@"; }
rnbox skills --json
rnbox skills debug
```

The catalog works without a device. A topic prints Markdown or, with `--json`, result.markdown and result.topic metadata including version and revision. Read only the relevant topics.

| Topic | Package | Task |
| --- | --- | --- |
| install | rnbox | Set up Debug, check Release or remove the bridge |
| sessions | rnbox | Run Hosted sessions |
| visual | rnbox | Capture and compare PNGs |
| debug | @rnbox/client | Trace views to JSX and read diagnostics |
| network | @rnbox/client | Inspect XHR details, verify press evidence and read native timing when granted |
| e2e | @rnbox/test | Assert joint conditions |
| performance | @rnbox/performance | Compare React profiles |

## Install local archives

From the built repository with a populated npm cache, create a separate tools directory.

```sh
tools=$(mktemp -d)
mkdir "$tools/archives"
npm pack --ignore-scripts --offline --workspaces --include-workspace-root --pack-destination "$tools/archives"
printf '%s\n' '{"private":true,"type":"module"}' > "$tools/package.json"
(cd "$tools" && npm install --offline --ignore-scripts --no-audit --no-fund ./archives/*.tgz)
export RNBOX_SOURCE="$tools/node_modules/rnbox"
node "$RNBOX_SOURCE/bin/rnbox" skills --json
```

For long-term use choose a permanent private directory outside the app. The minimum set is rnbox and @rnbox/client. Add the other archives for their SDKs and topics.

## Check updates

Read result.updates at task start. For pending checks run `rnbox updates --json` once outside measurements. Use `rnbox updates --connected --json` for live protocol checks. Local issues can surface without a release channel.

No source is configured by default. Set `RNBOX_UPDATE_SOURCE` to an absolute owner-controlled file or fixed HTTPS URL without credentials, query parameters or redirects. `RNBOX_UPDATE_CHANNEL` defaults to stable. `RNBOX_NO_UPDATE_CHECK=1` disables even explicit checks. Disabled, unknown, stale and unconfigured states leave currency unknown.

Example manifest for a 1.x client and 1.0.0 SDK

```json
{"schemaVersion":1,"channel":"stable","packages":[
  {"name":"@rnbox/performance","version":"1.1.0","clientRange":"^1.0.0","reason":"profile-accuracy"}
]}
```

Report recommended and relevant optional updates together with versions, reason, benefit and rebuild costs. Pause only operations affected by required updates. Respect a refusal for the task. Obtain approval before updating, keep the previous tools for rollback and verify the catalog, changed topics and scenario after switching.

## Install or migrate the project skill

```sh
rnbox skills meta plan --json
# Review action, owner and path, then set digest to result.digest
rnbox skills meta apply --plan "$digest" --json
```

Review action, owner and path before applying. Leave unchanged files alone. Preserve conflicting files and journals. Migration keeps the port, keys and permissions. For rollback use a fresh legacy plan as described in the [installation topic](../skills/install.md). Old installations identify the legacy guide by digest. When migrating an original v1 guide, RNBox verifies its exact template and profile and keeps a private copy for rollback until removal. Other installations use the English v1 template.
