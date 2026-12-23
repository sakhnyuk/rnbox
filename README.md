# RNBox

Debug and test React Native apps with AI coding agents.

RNBox gives your agent a CLI and a TypeScript API for a running app. It can trace a native view back to the JSX that rendered it, interact with the app and check the result.

[Website](https://rnbox.dev/) · [Docs](https://rnbox.dev/docs/) · [Installation](#installation) · [TypeScript API](https://rnbox.dev/docs/typescript/) · [Hosted sessions](https://rnbox.dev/docs/sessions/)

## What can an agent investigate?

| Ask your agent | What it can check |
| --- | --- |
| “Which request did Save start?” | [Check the action evidence](https://github.com/sakhnyuk/rnbox/blob/main/docs/INSPECTION.md#did-this-press-start-the-request) on a compatible Embedded Debug target and verify the resulting UI. |
| “Why does Save fail?” | [Trace the XHR](https://rnbox.dev/docs/network/), check the types of allowed JSON fields and locate the call site. |
| “Where is this field rendered?” | [Inspect the native tree](https://rnbox.dev/docs/native/) and follow the React owner chain to a source location. |
| “Why is typing slow?” | [Record React commits](https://rnbox.dev/docs/performance/) during the same interaction before and after a change. |
| “Did the fix work?” | [Repeat the failing steps](https://rnbox.dev/docs/verify/) and wait for the expected UI state. |

## Installation

For **Expo Router**, use a local development build on SDK 58 or try the experimental SDK 59 beta profile. See the [Expo setup guide](https://github.com/sakhnyuk/rnbox/blob/v0.2.0/docs/EMBEDDED-SETUP.md#expo-development-builds) for prerequisites. Expo Go cannot load the native bridge.

Use Node 26 and npm 11. [Copy the install prompt](https://rnbox.dev/#install) into your coding agent in a trusted React Native app. The agent checks your project, plans the Debug changes and verifies the running app. [Check compatibility](https://rnbox.dev/docs/compatibility/) before building.

To install the CLI yourself, use a separate tools directory outside the app. Run the following from the app root.

```sh
tools="$HOME/.rnbox-tools/0.2.0"
mkdir -p -m 700 "$tools"
npm install --prefix "$tools" --ignore-scripts --save-exact rnbox@0.2.0
export RNBOX_SOURCE="$tools/node_modules/rnbox"
rnbox() { node "${RNBOX_SOURCE:?}/bin/rnbox" "$@"; }
rnbox skills install
rnbox embedded doctor --json
```

The CLI includes `@rnbox/client`. For joint assertions or React measurements, add `@rnbox/test@0.2.0` or `@rnbox/performance@0.2.0` to the same install command. Follow the [Debug setup guide](https://rnbox.dev/docs/install/) to connect your app.

## Compatibility and limits

**Embedded** adds a Debug bridge to your app and keeps your runtime, native modules and storage. The tested bare setup uses React Native 0.88.2, React 19.3.0, Metro 0.87.3, Hermes and Fabric on an Android 16 emulator and an iOS 27 simulator.

- Use synthetic data. Keep Debug builds and connection keys private. Detailed XHR capture requires an explicit policy and a separate recording.
- Programmatic actions invoke app handlers. Verify physical gestures, keyboard behavior and system dialogs on a device.
- For multiple runtimes, use the [RNBox host](docs/BUILD.md). Sessions share a native process, files, cookies and network access. They cannot guarantee independent accounts.

## Development

Run `npm test` to build the workspaces and run the Node.js tests. Device checks are separate. See the [architecture](ARCHITECTURE.md) and [session protocol](PROTOCOL.md).

## License

[MIT](LICENSE)
