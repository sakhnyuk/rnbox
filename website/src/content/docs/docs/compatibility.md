---
title: Compatibility
description: Check the local Debug requirements and evidence for each platform.
---

Use a local Hermes and Fabric Debug build. Check the live operations with `rnbox status --json`. A successful build alone cannot confirm inspection, actions or timing support.

## Current build evidence

We tested the 0.3.0 release candidate on an arm64 Android emulator and an arm64 iOS Simulator. The iOS builds used CocoaPods. Each project used React Native 0.88.2 and went through a Debug → Release → Debug build sequence.

| Project | Android | iOS |
| --- | --- | --- |
| Bare React Native | Passed | Passed after [build recovery](/docs/troubleshooting/#ios-build-recovery) |
| Blank Expo SDK 58.1.5 app | Passed | Passed |
| Expo SDK 58.1.5 with a custom entry, dynamic app config and Metro wrappers | Passed | Passed |

Both Debug runs connected through local Metro and returned a component tree. In Release, the app files, JavaScript source lists and native registrations matched clean builds without RNBox. All six Release builds rendered offline. A separate 80-second check per build recorded no connections to the local Metro port.

Physical devices and signed store builds remain unverified.

## Fast Refresh and reload

We also installed RNBox 0.3.0 from npm in a bare React Native 0.88.2 app. On both platforms, editing and restoring a visible title with Fast Refresh kept the same target, runtime and connection.

A full Metro reload kept the target ID and replaced the runtime and connection. The SDK rejected reads and presses using old node references with `STALE_REF`. After a reload, reconnect to the intended target and run `inspect` again to get fresh references.

## Other versions

| Project | Android | iOS |
| --- | --- | --- |
| Bare RN 0.88.1 and 0.89.1 | Core builds without the pinned native timing hooks | Unverified |
| Expo SDK 59 | Unverified | Check CocoaPods and SwiftPM separately |

Confirm launch, reload, startup requests and the operations you need using your installed package. Check measured transport support on each runtime.

## Project setup

Use the [final Metro wrapper](/docs/install/) in bare React Native or an Expo development build. Preserve Expo Router, existing wrappers and dynamic app config. Doctor cannot verify arbitrary config composition. Keep the project’s native dependency manager. Expo Go, remote Metro and cloud builds are outside this workflow.

Check [Release output](/docs/remove/) with the development dependency installed. If a project requires zero SwiftPM linker inputs, inspect the link separately. An empty object can be present without adding executable code.
