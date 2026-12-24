---
title: Compatibility
description: Check the local Debug requirements and evidence for each platform.
---

Use a local Hermes and Fabric Debug build. Check the live operations with `rnbox status --json`. A successful build alone cannot confirm inspection, actions or timing support.

## Current build evidence

| Project | Android | iOS |
| --- | --- | --- |
| Bare RN 0.88.2 | Debug and Release APK checks | Final local Metro validation pending |
| Expo SDK 58 with RN 0.88.2 | Debug and Release APK checks | Final CocoaPods validation pending |
| Bare RN 0.88.1 and 0.89.1 | Core builds without the pinned native timing hooks | Unverified |
| Expo SDK 59 | Unverified | Check CocoaPods and SwiftPM separately |

The Android checks compared uncompressed Release files to clean builds. They used local package overlays. Confirm launch, reload, startup requests and the operations you need using your installed package. Check measured transport support on each runtime.

## Project setup

Use the [final Metro wrapper](/docs/install/) in bare React Native or an Expo development build. Preserve Expo Router, existing wrappers and dynamic app config. Doctor cannot verify arbitrary config composition. Keep the project’s native dependency manager. Expo Go, remote Metro and cloud builds are outside this workflow.

Check [Release output](/docs/remove/) with the development dependency installed. If a project requires zero SwiftPM linker inputs, inspect the link separately. An empty object can be present without adding executable code.
