---
title: Hosted sessions
description: Use the RNBox host when a task needs separate runtimes.
---

Embedded uses the app’s runtime. Hosted creates a runtime for each named session inside the RNBox host. Choose Hosted when you need separate JS sessions or [PNG comparisons](/docs/screenshots/).

## Start one session

Use the [trusted CLI](/docs/install/). Set `APP` to a supported project’s absolute path and `PLATFORM` to `android` or `ios`. Start the project’s required services and choose a running emulator or simulator.

```sh
rnbox skills sessions
rnbox doctor --project "$APP" --platform "$PLATFORM" --json
```

Continue only after reviewing the selected host and a successful doctor result.

```sh
rnbox start --project "$APP" --platform "$PLATFORM" --json
rnbox session create A --project "$APP" --json
rnbox session list --json
rnbox inspect --session A --project "$APP" --json
```

Create `B` the same way for another runtime. Use `rnbox show B` to bring it forward. For independent Fast Refresh, use separate working copies with compatible native builds.

## Account for shared state

Sessions share the native process, files, cookies, network and connected MMKV. Isolation was confirmed only for the session AsyncStorage adapter. Do not assume independent signed-in accounts.

## Clean up

Destroy only your session with `rnbox session destroy A`. Use `rnbox stop` only if you own the Hosted server and all users are finished. For Embedded close the Debug app or [remove the dependency](/docs/remove/).
