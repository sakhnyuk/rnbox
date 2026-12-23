# Embedded setup

Use the [agent prompt](EMBEDDED-PROMPT-v1.md) or follow this guide in a trusted app with synthetic data. The [install topic](../skills/install.md) covers recovery and migration.

## Expo development builds

Use a local development build with Expo Router and `expo-dev-client`. Expo Go cannot load the native bridge. Use Node 26 and npm 11. From the Expo app root, install RNBox outside the app or reuse a trusted RNBox 0.2.0 installation.

```sh
tools="$HOME/.rnbox-tools/0.2.0"
mkdir -p -m 700 "$tools"
npm install --prefix "$tools" --ignore-scripts --save-exact rnbox@0.2.0
export RNBOX_SOURCE="$tools/node_modules/rnbox"
rnbox() { node "${RNBOX_SOURCE:?}/bin/rnbox" "$@"; }
rnbox skills --json
rnbox skills install
rnbox embedded doctor --json
```

The following local projects passed installation, native regeneration and removal. Treat SDK 59 as experimental and verify each capability in the running app.

| Expo | React Native | Router | Dev client | Android | iOS |
| --- | --- | --- | --- | --- | --- |
| 58.1.4 | 0.88.2 | 58.1.1 | 58.0.23 | Gradle | CocoaPods |
| 59.0.7 (beta) | 0.89.1 | 59.0.7 | 59.0.4 | Gradle | SwiftPM or CocoaPods |

Use React 19.3, Metro 0.87 or 0.88, Hermes, Fabric and packages installed as real directories in the app's `node_modules`. RNBox 0.2.0 also requires `expo-router/entry`, `expo-dev-client`, a static `app.json` and the standard Metro and Babel configuration. Later versions keep the project's own setup.

- **Entry.** Any `package.json` main that Expo CLI resolves to one file, including `index.ts` and `expo/AppEntry`. Platform-specific entry files are unsupported. Router and the dev client are optional.
- **Metro and Babel.** The worker wraps the Babel transformer selected by the loaded config, so custom transformers keep working. `metro.config.js` must assign `module.exports`. It can export an object, a promise or a function. Babel settings are never inspected.
- **Dynamic app config.** RNBox does not evaluate or edit `app.config.*`, so no prebuild plugin is registered. After each native regeneration, finish dependency setup and repeat the original apply command. It restores the bridge with the same target and keys and returns `changed: true`.
- **Native files.** Config plugins may add imports, statements and Gradle scripts. The doctor still requires the standard Expo factory and scene.

Symlinked installations such as pnpm's default layout, extended network tracing and cloud builds are outside this profile. Check the installed versions and generated files with the doctor before changing an existing app.

The network log covers XMLHttpRequest. On the SDK 58 iOS sample, an explicit XHR appeared in the log while a call to `fetch` did not. Confirm the app's request path before relying on this log.

1. Choose one platform per checkout. If native files are missing, run the app's usual prebuild explicitly. For example, use `node_modules/.bin/expo prebuild --platform android --no-install`. Review any changes before continuing. Never use `--clean` on a working copy with native edits.
2. For CocoaPods, run `pod install` in a freshly generated iOS project or `pod install --deployment` with a matching lockfile. SDK 59 with `ios.useCocoaPods: false` uses Swift Package Manager. Let Expo finish generating its local packages. A Podfile can exist in either layout.
3. Rerun the doctor, save a clean Release baseline and follow [Choose operations](#choose-operations). Keep the same private `RNBOX_HOME` outside Git on the project volume. Apply registers a local plugin in a static `app.json`, creates or wraps `metro.config.js` and adds Debug files. Keep the tools installation and private home available for future prebuilds.
4. Rebuild the development client. Start Metro with `node_modules/.bin/expo start --dev-client --clear`. [Start the listener](#launch-and-verify), open the project in the client and verify the app after the launcher closes. Recheck the target and capabilities after reload.
5. After native regeneration, complete dependency setup and repeat the original apply command with the same plan digest. Expect the same target and `changed: false`, or `changed: true` with dynamic app config. On conflict preserve the journal and inspect changed files before retrying. [Remove the bridge](#release-and-removal) before switching SDKs, dependency managers or tools installations.

## Check a bare React Native project

Relay was tested with React Native 0.88.2, React 19.3.0, Metro 0.87.3, Hermes and Fabric. RNBox 0.2.0 requires these exact versions. Later versions accept React Native 0.88.x, React 19.3.x and Metro 0.87 or 0.88 with custom Metro and Babel settings. Extended tracing still requires the pinned sources. Other layouts need verification.

| Platform | Project shape | Test environment |
| --- | --- | --- |
| Android | Kotlin, one `:app`, standard PackageList | Android 16 arm64 emulator, JDK 21, SDK 37, NDK 27.1.12297006 |
| iOS | Swift scene, one app target and scheme, Debug and Release | iOS 27 arm64 simulator, Xcode and CocoaPods |

Install app dependencies. Before a fresh iOS install run `pod install --deployment` in ios and review the diff. Save a clean Release build for comparison. Keep a private `RNBOX_HOME` outside Git on the same filesystem. Use one checkout per installation.

Run from the app root with Node 26 and npm 11. For a new installation use a private tools directory outside the app. Add `@rnbox/test@0.2.0` for the optional TypeScript check and `@rnbox/performance@0.2.0` for measurements. If you already have a trusted installation, keep its absolute `RNBOX_SOURCE` and start at the shell function.

```sh
tools="$HOME/.rnbox-tools/0.2.0"
mkdir -p -m 700 "$tools"
npm install --prefix "$tools" --ignore-scripts --save-exact rnbox@0.2.0
export RNBOX_SOURCE="$tools/node_modules/rnbox"
rnbox() { node "${RNBOX_SOURCE:?}/bin/rnbox" "$@"; }
rnbox skills --json
rnbox skills install
rnbox embedded doctor --json
```

If `active` identifies an installation, check its platform, target and policy before continuing. Resolve blockers and unknowns first.

## Choose operations

Use a free listener port. Set `platform=ios` for iOS. This form example leaves ordinary text hidden. Use `--test-data` only with explicit permission for synthetic data.

```sh
platform=android
port=18473
ops=press,fill,wait,owners
rnbox embedded plan --platform "$platform" --operations "$ops" --port "$port" --json
```

Review files, prerequisites, reasons and policy. A candidate still needs live verification. Set `digest` to the returned plan digest. Repeat every option exactly. Replan if the project changes.

```sh
rnbox embedded apply --platform "$platform" --operations "$ops" --port "$port" --plan "$digest" --json
```

Save the returned `targetId` as `TARGET`. Check the diff and the new project skill. For detailed XHR access use the alternative plan below **before** applying.

## Network Inspector profile

For a fresh installation save this JSON in a local file and set `policy` to its absolute path. The example uses iOS Simulator. For Android Emulator change the origin to `http://10.0.2.2:4317`. Keep secrets out of the policy, which is visible to Metro and Debug builds.

```json
{
  "name": "relay",
  "routes": [{
    "origin": "http://127.0.0.1:4317",
    "methods": ["PATCH"],
    "path": "/tasks/101",
    "query": [],
    "request": { "headers": ["content-type"], "pointers": ["/important"] },
    "response": { "headers": ["content-type"], "pointers": ["/id", "/important", "/error"] }
  }]
}
```

```sh
ops=network,press
rnbox embedded plan --platform "$platform" --operations "$ops" --port "$port" --network-policy "$policy" --json
```

After review set `digest` to this plan's digest.

```sh
rnbox embedded apply --platform "$platform" --operations "$ops" --port "$port" --network-policy "$policy" --plan "$digest" --json
```

Changing an existing policy requires removal, a fresh installation, a Debug rebuild and a new binding. Confirm live `networkInspector` support before [recording](../packages/client/skills/network.md).

### Enable extensions for a specific route

These extensions require a compatible bare project. The Expo installer rejects them.

Choose the extensions **before** planning a fresh installation. Add the following property to the route object, alongside `methods` and `path`, to grant both extensions for this PATCH only.

```json
{ "extensions": ["correlation", "transport"] }
```

Set `ops=network,inspect,press,react` for press attribution and use that value in both commands above. For transport alone, grant only `["transport"]` and set `ops=network`. Neither grant expands the list of permitted fields. A recording must select the extensions again. Keep ordinary details captures available for cases that do not need them.

Review the additional Debug inputs in the plan. On Android the installer adds a managed Gradle block and selected Debug sources. The transform checks pinned React Native inputs, and the press path needs arm64 JNI. On iOS review the conditional scene declaration, factory, generated bridge and prebuilt Pods. The transport path requires the supported stock HTTP handler. Stop if the project uses a conflicting factory, incompatible template or unsupported dependency. Leave dependency sources, custom clients and Release behavior intact.

After rebuilding, check each requested extension in `status.networkInspector.extensions`. Verify its live sources and measures before starting a recording. If a code refresh invalidates the observed sites, reload the Debug app and verify the new runtime. Discard stale cursors and refs. A successful installation alone cannot establish that a request can be traced. See [press evidence and timing](INSPECTION.md#did-this-press-start-the-request).

## Launch and verify

Keep Debug products and both keys private. Disable shared caches and uploads. Build and install Debug. On Android run `:app:assembleDebug` and reverse both Metro and listener ports on the selected device. On iOS build the CocoaPods workspace or SwiftPM project with dedicated DerivedData. Start app services and Metro with a clean cache.

Bind from the app root and keep the exported context for all cooperating processes. Stop if binding fails.

```sh
export TARGET
RNBOX_CONTEXT=$(node --input-type=module -e '
  import {pathToFileURL} from "node:url";
  const {bind} = await import(pathToFileURL(process.env.RNBOX_SOURCE + "/dist/src/index.js"));
  console.log(await bind({targetId: process.env.TARGET}));
') && export RNBOX_CONTEXT
```

```sh
rnbox embedded start --json
# Open the installed app and wait for JS.
rnbox embedded verify --target "$TARGET" --json
rnbox status --json
```

Expect `ready: true` and verify the connected target, runtime, connection ID, data policy and capabilities. Read limitations for missing operations. Recheck after reload.

## Optional TypeScript check

This example uses the npm installation with `@rnbox/test` and a Relay list with a create button. Run it from the app root. The temporary script resolves packages from the tools directory.

```sh
runner=$(mktemp -d "$tools/check.XXXXXX")
cat > "$runner/check.mts" <<'TS'
import { connect } from 'rnbox';
import { createTest } from '@rnbox/test';
const app = await connect();
try {
  const s = await app.status();
  if (s.targetId !== process.env.TARGET) throw Error('STALE_TARGET');
  if (s.capabilities.inspect) await createTest(app).wait({testID: 'create'});
  console.log(s.targetId, s.capabilities);
} finally {
  await app.close();
}
TS
node "$runner/check.mts"
```

For a profiling run, open the editor first. With synthetic text enabled and the performance SDK installed, insert this inside the try block after reading status.

```ts
const { measure } = await import('@rnbox/performance');
if (!s.testData || !s.capabilities.profile || !s.capabilities.fill) throw Error('UNSUPPORTED');
const test = createTest(app);
const { ref } = await test.find({testID: 'title'});
const value = crypto.randomUUID();
const row = await measure(app, { record: true, settleMs: 400 }, async ({ action, remainingMs }) => {
  await action(() => app.fill(ref, value, {timeoutMs: remainingMs()}));
  await test.wait([{testID: 'title', value}, {testID: 'discard'}]);
});
console.log(row.confirmed, row.complete, row.profile?.commits, row.profile?.dropped);
```

## Release and removal

Build a full Release with the integration present. Compare manifest, DEX or Mach-O, resources and JS bundle against the clean baseline. Check that the scanner detects both keys, observers and bridge in Debug without printing credentials. Verify their absence in Release and confirm normal launch without a listener connection.

For bare projects, remove the bridge before reinstalling Pods. Keep the original checkout, home and UUID for cleanup. On Expo, verify that removal clears the plugin registration and restores the original Metro configuration.

```sh
rnbox embedded stop --json
rnbox embedded remove --target "$TARGET" --json
```

Wait for active work on `BUSY`. Resume an interrupted removal with the same UUID. Review the diff, remove your port forwards and Debug artifacts, then verify the ordinary build and launch. Repeat setup after Pods changes.
