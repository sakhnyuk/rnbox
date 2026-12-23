---
title: Install with your agent
description: Configure a Debug bridge in a trusted React Native or Expo Router project.
---

Use Node 26, npm 11 and a trusted React Native or Expo Router app with synthetic data. Check [compatibility](/docs/compatibility/) and choose a simulator or emulator before editing native files.

## Copy the prompt

[Build a prompt](/#install) for UI, network or profiling. Paste it into the agent working in your **application directory**. Leave the path blank for a new npm installation. The prompt keeps text access off unless you opt in.

## Install the CLI yourself

If the agent already installed RNBox, reuse its `RNBOX_SOURCE` and skip to the plan. Otherwise run this from the app root to keep the tools outside your app dependencies.

```sh
tools="$HOME/.rnbox-tools/0.2.0"
mkdir -p -m 700 "$tools"
npm install --prefix "$tools" --ignore-scripts --save-exact rnbox@0.2.0
export RNBOX_SOURCE="$tools/node_modules/rnbox"
```

The CLI installs `@rnbox/client` automatically. For [joint checks](/docs/verify/) or [profiling](/docs/performance/), append `@rnbox/test@0.2.0` or `@rnbox/performance@0.2.0` to the install command. Keep this directory for later sessions.

## Prepare an Expo development build

Use a local Expo Router app with `expo-dev-client`. Check the [Expo requirements](/docs/compatibility/#expo-development-builds) before editing. If the native project is missing, review the app's config plugins and run the project's usual prebuild for the selected platform. Preserve native changes and avoid clean prebuild on a working copy. Finish CocoaPods or SwiftPM setup before applying RNBox.

The installer registers a local plugin in `app.json` and configures Metro for the selected Debug platform. Keep the same tools and private `RNBOX_HOME` for later prebuilds. After regeneration, complete native dependency setup and repeat the original apply command with the same plan digest. Expect the same target and `changed: false`.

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

Follow the generated `.agents/skills/rnbox/SKILL.md` to bind the target, build and install Debug, configure device ports, and run Metro. For Expo, rebuild the development client and start Metro with `node_modules/.bin/expo start --dev-client --clear`. Start the listener before opening your app. Check the app tree after the launcher closes and again after reload.

```sh
rnbox embedded start --json
# Open the installed Debug app and wait for JavaScript.
rnbox embedded verify --target "$TARGET" --json
rnbox status --json
```

Confirm the UUID, platform, data policy and capabilities. Run [your first check](/docs/first-check/) and [verify Release](/docs/remove/) before considering setup complete.
