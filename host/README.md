# Android Emulator host

Use the [Hosted build guide](../docs/BUILD.md) to build for an app. The Debug host runs separate Hermes runtimes and Fabric surfaces in a shared process. The Relay profile uses RN 0.88.2, React 19.3.0, Screens 4.31.0, Safe Area Context 5.11.1 and AsyncStorage 2.2.0.

## Manual Relay build

Run from the RNBox root. Adjust the JDK and SDK paths for your machine.

```sh
export JAVA_HOME=/opt/homebrew/opt/openjdk@21
export ANDROID_HOME="$HOME/Library/Android/sdk"
cd host
npm ci
cd android
./gradlew --no-daemon -PreactNativeArchitectures=arm64-v8a testDebugUnitTest assembleDebug
```

Install `host/android/app/build/outputs/apk/debug/app-debug.apk` on the emulator. For x86_64 use the matching reactNativeArchitectures value. Native modules use autolinking and codegen. The application supplies JS dependencies.

## Connect and inspect

For Relay run `npm run api` in its project. The emulator reaches the API at `http://10.0.2.2:4317`. Follow [manual connection](../docs/SESSIONS.md#manual-connection). Keep the connection URL private. Verify the host with `rnbox session list --json`. Create one session per checkout and inspect before showing it. Hide the current owner before showing another.

The host connects to `ws://10.0.2.2:<port>/host` with a bearer token. Metro uses the fixed Android bundle path and rejects redirects. The [protocol fixture](android/app/src/test/resources/android.jsonl) covers creation, inspection, input, reset and stale requests.

Disconnect releases all sessions. A new hostRunId starts with an empty registry. Reset retains the session AsyncStorage snapshot. Destroy discards it. See [isolation checks](../examples/isolation/README.md) and [capture limits](android/README.md).
