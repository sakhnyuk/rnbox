# iOS Simulator host

The Apple Silicon Debug host runs RN 0.88.2, React 19.3.0, Hermes and Fabric. The Relay profile includes Screens 4.31.0, Safe Area Context 5.11.1 and AsyncStorage 2.2.0. The host uses the app's index.js and component name from app.json.

## Build for a project

Set APP_A to the app directory with dependencies installed. Run from RNBox with Xcode, CocoaPods and a booted simulator.

```sh
npm ci
npm run build
./bin/rnbox doctor --project "$APP_A" --platform ios --json
./bin/rnbox build --project "$APP_A" --platform ios --json
./bin/rnbox start --project "$APP_A" --platform ios --json
./bin/rnbox session create A --project "$APP_A" --json
```

Use [host selection](../../docs/BUILD.md) to review Managed and Injected candidates. Managed builds a template. Injected uses a supported copy of the app with its scene and native initialization. A cold launch without an RNBox request uses normal startup.

## Resources and diagnostics

Each session owns an RCTHost and UIWindow. Files, cookies, network and linked MMKV are shared. Check host.resources and require isolated AsyncStorage when needed. See the [storage check](../../examples/isolation/README.md).

The TurboModule receives [structured JS signals](../../examples/diagnostics-js.jsonl) up to 4 KiB without exception text, console arguments or session addresses. The queues hold 32 signals per runtime before main-thread delivery and 64 events per WebSocket connection. Check logDropped for lost console messages and dropped for missing observations that may affect health.

## Manual Relay build

Use this alternative for the fixed profile. Run from the repository root.

```sh
npm ci
npm run build
cd host
npm ci
cd ios
Tests/run.sh
pod install --deployment
xcodebuild -workspace RNBox.xcworkspace -scheme RNBox -configuration Debug \
  -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath "$PWD/build/DerivedData" ARCHS=arm64 ONLY_ACTIVE_ARCH=YES \
  CODE_SIGNING_ALLOWED=NO build
```

For the optional MMKV check run from host/ios with the app's native dependencies available.

```sh
Tests/mmkv.sh "$APP_A/ios/Pods/MMKVCore/Core" "$APP_A/node_modules/react-native-mmkv"
```

## Manual launch

Install the Debug app on Simulator. From RNBox use a dedicated home.

```sh
export RNBOX_HOME="$HOME/.rnbox-ios"
./bin/rnbox start --json
```

Open the private connectUrl in Simulator. Wait for the iOS host and set APP_A and APP_B to compatible checkouts. The following lifecycle example ends the server.

```sh
./bin/rnbox session list --json
./bin/rnbox session create A --project "$APP_A" --json
./bin/rnbox session create B --project "$APP_B" --json
./bin/rnbox inspect A --json
./bin/rnbox inspect B --json
./bin/rnbox show A
./bin/rnbox hide A
./bin/rnbox show B
./bin/rnbox session reset B --json
./bin/rnbox session destroy A
./bin/rnbox session destroy B
./bin/rnbox stop
```

## Verify a session

Before cleanup inspect the mounted tree, show and hide the window, then confirm that an edit reaches the intended checkout. After reset verify the new generation and retained session storage. A new session after destroy should begin with fresh storage.

With A running, capture the window using

```sh
./bin/rnbox screenshot A --out ./a.png
./bin/rnbox screenshot A --test-id create --out ./create.png
```

Check the source, scale, dimensions and window owner. Verify system dialogs and keyboard separately. See [capture and comparison](../../src/visual/README.md).
