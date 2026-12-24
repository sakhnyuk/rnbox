# Run RNBox in your Debug app

Use Node 26 or newer in the app directory. Embedded uses the app’s own React Native runtime, native modules and storage. Work on a trusted machine with a local Metro process. Use a development build for Expo. Expo Go cannot load the native module.

## Add the dependency

Use the app’s existing package manager. For npm, run

```sh
npm install -D rnbox
```

The equivalents are `yarn add -D rnbox`, `pnpm add -D rnbox` and `bun add -d rnbox`. Use a build that exports `rnbox/metro`. The CLI includes `@rnbox/client`. Add matching `@rnbox/test` or `@rnbox/performance` development dependencies only for those SDKs. In examples, `rnbox` means the installed executable, normally `./node_modules/.bin/rnbox` from the app root.

## Wrap the final Metro configuration

Keep existing wrappers and pass their final result to `withRNBox` once. For an existing CommonJS config append this line after its export.

```js
module.exports = require('rnbox/metro').withRNBox(module.exports);
```

If you have no config, create `metro.config.js` using the appropriate default. For a bare React Native app, use

```js
const { getDefaultConfig } = require('@react-native/metro-config');
const { withRNBox } = require('rnbox/metro');
module.exports = withRNBox(getDefaultConfig(__dirname));
```

### Expo development builds

For Expo, use the app’s Expo default. Keep Expo Router, existing plugins, app config and entry point intact.

```js
const { getDefaultConfig } = require('expo/metro-config');
const { withRNBox } = require('rnbox/metro');
module.exports = withRNBox(getDefaultConfig(__dirname));
```

For an ESM config, import `{ withRNBox }` from `'rnbox/metro'` and change the existing default export to `export default withRNBox(config)`. Here `config` is your final config. Leave function and promise exports intact inside the wrapper.

### Production installs without development dependencies

If a build runs Metro after omitting devDependencies, set `NODE_ENV=production` for that build and branch **before** loading RNBox. Use one of these alternatives in place of the unconditional wrapper. Keep the project’s own Metro dependencies available.

For CommonJS, append the guard after the original export.

```js
if (process.env.NODE_ENV !== 'production')
  module.exports = require('rnbox/metro').withRNBox(module.exports);
```

For ESM, keep the original config construction and replace the default export. Expo 58 can load an ESM config synchronously. A top-level await can break that path even inside an inactive branch.

```js
import { createRequire } from 'node:module';
export default process.env.NODE_ENV !== 'production'
  ? createRequire(import.meta.url)('rnbox/metro').withRNBox(config)
  : config;
```

## Rebuild and connect

1. Sync native dependencies as usual. For a CocoaPods project run the project’s normal pod install. Keep the existing SwiftPM or Expo workflow. RNBox needs no edits to native sources, installed libraries, config plugins or the app entry.
2. Restart the project’s normal Metro process with the new config. Use the local bundle URL on the actual port. Use loopback on Simulator and loopback via the existing reverse mapping or the standard Android emulator alias `10.0.2.2` on Emulator. For Expo, use the local development client with `npx expo start --dev-client --localhost`. LAN, tunnel and browser connections are unsupported.
3. Rebuild Debug once and launch the app in the foreground. Run the local CLI in the same checkout.

```sh
./node_modules/.bin/rnbox status --json
./node_modules/.bin/rnbox inspect --json
```

The CLI and TypeScript API select a single live target automatically. Check the app identity and live capabilities before acting. For several targets, choose the intended ID from the reported choices and add `--target <id>` to each applicable command. A lost binding needs attention. Inspect again after reload, replacement or reconnect. Check an uncertain write’s effect before issuing another action.

### Optional diagnostics

- `rnbox embedded doctor --json` checks the declaration, local Metro export and recognizable wrapper syntax without evaluating config. Unknown means review the active export. Static checks cannot establish that the app is connected.
- `rnbox embedded verify --json` checks a live Embedded target and reports capabilities and limitations. Add `--target <id>` when needed. For a missing target, check the app’s foreground state, Debug build, native dependency sync, project path and bundle origin. Restart the correct Metro after a config change. Check versions and rebuild after a native update.
- For a missing operation, check live limitations. A missing or ambiguous mounted surface can prevent actions while other observations remain available. Check the effect of each action on the actual screen.

### iOS build recovery

With RN 0.88.2, CocoaPods and Xcode 27.3, a dependency change followed by pod install after a Release build can leave stale React Native binaries when configuration stamps disappear. If Debug then fails on undefined Sealable symbols, try an ordinary Release build followed by Debug with the same dependencies. This also occurred without RNBox. Leave generated Pods and upstream scripts intact.

## Local data and Release checks

Local processes with equivalent access to the machine and Metro are trusted. Keep Debug builds local. Ordinary text and bounded, masked network history can be available from startup. Use synthetic data and keep output private. Fixed masking cannot identify every sensitive value. Secure inputs remain protected. Trace extensions require an explicit command.

Test Release with the dependency installed as well as any production-only install. Compare against a clean build in the same path. Check registration, JS or Hermes output, native code, resources and launch without Metro. Verify the Debug control actually contains RNBox. For SwiftPM distinguish an empty linker input from executable code. Check linker inputs separately when absence is required.

## Remove Embedded

If you requested a standalone project guide, remove it first with `rnbox skills meta remove` if still unchanged. Restore the original Metro export and remove only RNBox imports. Use the same package manager to remove `rnbox` and any optional SDKs you no longer need, for example `npm uninstall rnbox`. Sync native dependencies, restart Metro, rebuild and check ordinary launch. Preserve unrelated edits and existing wrappers.
