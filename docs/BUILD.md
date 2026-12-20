# Build a Hosted app

Use macOS arm64, Node 26.13.1 and npm 11.20.0. Run `npm ci && npm run build` in RNBox. Set `APP` to the absolute path of a trusted app with dependencies installed. The bare profile uses RN 0.88.2, React 19.3.0, Metro 0.87.3, Hermes and Fabric.

- [Android](../host/README.md) requires JDK 21, SDK Platform 37, Build Tools 37.0.0, NDK 27.1.12297006, an active adb server and an arm64-v8a emulator. Screenshots require Android 10 or later.
- [iOS](../host/ios/README.md) requires Xcode, CocoaPods and a booted iOS 16 or later simulator.

## Select a host

Run the check for your platform. Pass the same `--device` ID to doctor, build and start if multiple devices are available.

```sh
./bin/rnbox doctor --project "$APP" --platform android --host auto --json
./bin/rnbox doctor --project "$APP" --platform ios --host injected --json
```

Inspect `ok`, `checks`, `host.selected`, `host.reason` and `host.candidates`. Resolve failures before continuing.

- `auto` prefers Managed and can select Injected before building. A failed build ends the attempt.
- `managed` builds the local.rnbox.host template. The experimental Expo profile requires Managed.
- `injected` builds local.rnbox.injected from an app copy. Android requires supported Kotlin entry points. Application.onCreate runs again in the :injected process. iOS requires a supported Swift scene, compatible Podfile.lock and shared scheme. Cold launch without an RNBox request restores normal startup.

## Native dependencies

| Tested versions | Constraints |
| --- | --- |
| Screens 4.31.0, Safe Area Context 5.11.1, AsyncStorage 2.2.0 | Any subset. The AsyncStorage adapter uses session storage. |
| Nitro Modules 0.37.2, MMKV 4.3.2 | MMKV requires Nitro and shares storage. Avoid concurrent listeners and hooks. Use remove(key) for your own key. Never delete an open database. |
| Worklets 0.14.2, Reanimated 4.8.1, Gesture Handler 3.5.1 | Reanimated requires Worklets. Preserve app Babel settings. |
| SVG 15.16.2, Skia 2.14.0 | Standard Ganesh build with 154.0.0 binaries. |

## Build cache

```sh
./bin/rnbox build --project "$APP" --platform android --json
./bin/rnbox cache list --json
```

Review artifact, bytes, key, modules, cache and reason. A miss lists input groups changed since the last build for the platform. The key includes host mode and adapter version. Builds default to `$HOME/.rnbox/builds`. Set an absolute private `RNBOX_HOME` outside the app for a separate cache and server.

Use `./bin/rnbox start --project "$APP" --platform android --host auto --json` to build or reuse an artifact, install it and wait for a connection. Substitute ios as needed. Continue with [sessions](SESSIONS.md).

## Android preflight

Without a platform, doctor runs a preliminary Android check only. Replace the example path and serial number.

```sh
./bin/rnbox doctor --project ../rnbox-pilot
./bin/rnbox doctor --project ../rnbox-pilot --device emulator-5554 --json
```

Set JAVA_HOME and ANDROID_HOME or ANDROID_SDK_ROOT. Put adb on PATH and start its server first. The default local port is 5037, configurable with ANDROID_ADB_SERVER_PORT. Exit codes are 0 for success, 1 for environment or project issues and 2 for invalid usage. Verify the actual build, OS, native modules and Fast Refresh separately.
