---
title: Install with your agent
description: Configure a Debug bridge in a trusted bare React Native project.
---

Use a trusted checkout of your application with synthetic data. You need an absolute path to a local RNBox checkout or an installed RNBox package, plus a device or simulator for the target platform. Check [compatibility](/docs/compatibility/) before editing native files.

## Copy the prompt

[Build a prompt](/#install) for UI, network, performance or all features. Paste it into the agent working in your **application directory**. For a first inspection, you can also copy this short version.

```text
Inspect the native views of this trusted bare React Native app.
Ask me for the absolute path to my trusted RNBox installation.
Follow its skills install topic. Show the plan before applying it.
Use Embedded in Debug only. Keep text access off.
Preserve normal startup, verify the live target and read the tree.
Compare Release with a clean baseline. Leave the project skill
and removal instructions. Keep keys and Debug artifacts private.
```

## Check the plan

For an unbuilt source checkout, use Node 26 and npm 11 to run `npm ci && npm run build` in RNBox. Skip this build for a prepared package. Set `RNBOX_SOURCE` to its trusted directory. From the app root, use this shell function for the CLI examples throughout the guides.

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
