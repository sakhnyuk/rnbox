---
title: Compatibility
description: Check platform coverage and native project requirements.
---

## Expo development builds

RNBox 0.2.0 works with local Expo Router development builds on an Android 16 arm64 emulator and an iOS 27 arm64 simulator. Use Hermes, Fabric, React 19.3, Metro 0.88, a flat npm installation, `expo-router/entry`, `expo-dev-client` and a static `app.json`. Keep the default Expo Metro and Babel settings. Both config files can be absent.

| Expo | React Native | Android | iOS |
| --- | --- | --- | --- |
| SDK 58 (58.1.4) | 0.88.2 | Gradle | CocoaPods |
| SDK 59 beta (59.0.7, experimental) | 0.89.1 | Gradle | SwiftPM or CocoaPods |

All five Debug builds passed native inspection, JSX lookup, navigation, a native localization call, Fast Refresh and reconnection after reload. Release scans found no bridge or credentials. The SDK 59 Android Release launch remains unverified. [Verify your own Release](/docs/remove/) before distributing it.

Expo Go, dynamic app config, custom transformers, cloud builds and extended network tracing are outside this profile. A fetch can bypass the XHR journal. For iOS, keep the app's existing dependency manager. A Podfile can also exist in a SwiftPM project.

### Custom projects after 0.2.0

Versions after 0.2.0 also accept:

- Any single entry file, with or without Expo Router and `expo-dev-client`
- Custom Babel settings and Metro transformers
- `app.config.js` and `app.config.ts`. Repeat the apply command after each prebuild
- React Native 0.88.x patch releases and Metro 0.87 or 0.88

Symlinked installations such as pnpm's default layout remain unsupported.

## Bare React Native

The tested bare profile uses React Native 0.88.2, React 19.3.0, Hermes, Fabric and Metro 0.87.3. The checks below describe Relay runs. Recheck your own app on each platform.

| Platform | Project shape | Tested environment |
| --- | --- | --- |
| Android | Kotlin, one `:app`, standard PackageList | Android 16 emulator, arm64 |
| iOS | Swift scene, one app scheme and target, Debug and Release | iOS 27 simulator, arm64 |

Both platforms exercised inspection, programmatic input, XHR, logs, error recovery and Fast Refresh. The same draft check caught a missing reset button and passed after the fix. Component samples were incomplete in typing profiles.

### Bare build tools

- Android used JDK 21, SDK 37 and NDK 27.1.12297006. The SDK version describes the build tools. The emulator OS is a separate choice.
- On iOS, run `pod install --deployment` from `ios` and review changes before taking the baseline. [Remove the bridge](/docs/remove/) before a later Pods reinstall.

## Before installation

Keep the project and private `RNBOX_HOME` on the same filesystem. One checkout supports one Embedded installation. Use another checkout for a second platform.

Run `rnbox embedded doctor --json` for a static check. Treat unknown project layouts as unverified. A successful build alone cannot confirm that a particular operation works. Check [live capabilities](/docs/capabilities/) and test the operation.
