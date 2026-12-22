---
title: Install with your agent
description: Configure a Debug bridge in a trusted bare React Native project.
---

Use Node 26, npm 11 and a trusted bare React Native app with synthetic data. Check [compatibility](/docs/compatibility/) and choose a simulator or emulator before editing native files.

## Copy the prompt

[Build a prompt](/#install) for UI, network or profiling. Paste it into the agent working in your **application directory**. Leave the path blank for a new npm installation. The prompt keeps text access off unless you opt in.

## Install the CLI yourself

If the agent already installed RNBox, reuse its `RNBOX_SOURCE` and skip to the plan. Otherwise run this from the app root to keep the tools outside your app dependencies.

```sh
tools="$HOME/.rnbox-tools/0.1.0"
mkdir -p -m 700 "$tools"
npm install --prefix "$tools" --ignore-scripts --save-exact rnbox@0.1.0
export RNBOX_SOURCE="$tools/node_modules/rnbox"
```

The CLI installs `@rnbox/client` automatically. For [joint checks](/docs/verify/) or [profiling](/docs/performance/), append `@rnbox/test@0.1.0` or `@rnbox/performance@0.1.0` to the install command. Keep this directory for later sessions.

## Check the plan

Set `RNBOX_SOURCE` to your trusted RNBox installation directory. From the app root, use this shell function for the CLI examples throughout the guides.

```sh
rnbox() { node "${RNBOX_SOURCE:?}/bin/rnbox" "$@"; }
rnbox skills --json
rnbox skills install
rnbox embedded doctor --json
```

Review the selected platform, device, local port, native files and [operations](/docs/capabilities/). Keep ordinary text disabled unless you explicitly authorize synthetic data. If the app structure is unsupported, stop and inspect the diagnostic.

The agent should preserve a clean Release build and use the exact plan digest and flags when applying changes. Keep the installation UUID as `TARGET`. Exclude Debug output from version control, remote caches and uploads. It contains local credentials.

## Verify the installation

Follow the generated `.agents/skills/rnbox/SKILL.md` to bind the target, build and install Debug, configure device ports, and run Metro. Start the listener before opening your app.

```sh
rnbox embedded start --json
# Open the installed Debug app and wait for JavaScript.
rnbox embedded verify --target "$TARGET" --json
rnbox status --json
```

Confirm the UUID, platform, data policy and capabilities. Run [your first check](/docs/first-check/) and [verify Release](/docs/remove/) before considering setup complete.
