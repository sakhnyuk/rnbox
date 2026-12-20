---
title: Release and removal
description: Verify the production build and remove an Embedded installation.
---

## Check Release

Keep a clean baseline from before installation. With the Debug bridge installed, build a full Android `:app:assembleRelease` or iOS workspace Release in isolated build output.

Compare the manifest, compiled classes and DEX or Mach-O, resources and Hermes bundle. Confirm the bridge, observers and both keys are absent. Validate the same checks against Debug without printing keys. Launch Release and verify it makes no bridge connection. Check that the Release build works without the RNBox checkout.

## Remove Embedded

Confirm the installation UUID in `TARGET` and stop only your own listener. Stopping alone leaves the installation in place.

```sh
rnbox embedded stop --target "$TARGET" --json
rnbox embedded remove --target "$TARGET" --json
```

If removal is busy, let the other operation finish. For interrupted removal, retry with the original UUID. Preserve unrelated edits and the private installation journal when resolving conflicts.

Remove your temporary port forwards, Debug outputs and keys. Rebuild and open the ordinary app. Reinstallation requires a new binding and a fresh Debug build. For Hosted cleanup see [sessions](/docs/sessions/).
