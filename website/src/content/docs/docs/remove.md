---
title: Removal and Release checks
description: Remove the dependency and check your production build.
---

## Local data and Release checks

Local processes with equivalent access to the machine and Metro are trusted. Keep Debug builds local. Ordinary text and bounded, masked network history can be available from startup. Use synthetic data and keep output private. Fixed masking cannot identify every sensitive value. Secure inputs remain protected. Trace extensions require an explicit command.

Test Release with the dependency installed as well as any production-only install. Compare against a clean build in the same path. Check registration, JS or Hermes output, native code, resources and launch without Metro. Verify the Debug control actually contains RNBox. For SwiftPM distinguish an empty linker input from executable code. Check linker inputs separately when absence is required.

## Remove Embedded

If you requested a standalone project guide, remove it first with `rnbox skills meta remove` if still unchanged. Restore the original Metro export and remove only RNBox imports. Use the same package manager to remove `rnbox` and any optional SDKs you no longer need, for example `npm uninstall rnbox`. Sync native dependencies, restart Metro, rebuild and check ordinary launch. Preserve unrelated edits and existing wrappers.
