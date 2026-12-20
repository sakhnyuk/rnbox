---
title: Compatibility
description: Check platform coverage and native project requirements.
---

The tested Embedded profile uses bare React Native 0.88.2, React 19.3.0, Hermes, Fabric and Metro 0.87.3. The checks below describe Relay runs. Recheck your own app on each platform.

| Platform | Project shape | Tested environment |
| --- | --- | --- |
| Android | Kotlin, one `:app`, standard PackageList | Android 16 emulator, arm64 |
| iOS | Swift scene, one app scheme and target, Debug and Release | iOS 27 simulator, arm64 |

Both platforms exercised inspection, programmatic input, XHR, logs, error recovery and Fast Refresh. The same draft check caught a missing reset button and passed after the fix. Component samples were incomplete in typing profiles.

## Before installation

- Android used JDK 21, SDK 37 and NDK 27.1.12297006. The SDK version describes the build tools. The emulator OS is a separate choice.
- On iOS, run `pod install --deployment` from `ios` and review changes before taking the baseline. [Remove the bridge](/docs/remove/) before a later Pods reinstall.
- Keep the project and private `RNBOX_HOME` on the same filesystem. One checkout supports one Embedded installation. Use another checkout for a second platform.

Run `rnbox embedded doctor --json` for a static check. Treat unknown project layouts as unverified. A successful build alone cannot confirm that a particular operation works. Check [live capabilities](/docs/capabilities/) and test the operation.
