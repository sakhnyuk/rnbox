# RNBox

Debug and test React Native apps with AI coding agents.

RNBox gives your agent a CLI and a TypeScript API for a running app. It can trace a native view back to the JSX that rendered it, interact with the app and check the result.

[Website](https://rnbox.dev/) · [Docs](https://rnbox.dev/docs/) · [Installation](#installation) · [TypeScript API](https://rnbox.dev/docs/typescript/) · [Hosted sessions](https://rnbox.dev/docs/sessions/)

## What can an agent investigate?

| Ask your agent | What it can check |
| --- | --- |
| “Which request did Save start?” | [Check the action evidence](https://github.com/sakhnyuk/rnbox/blob/main/docs/INSPECTION.md#did-this-press-start-the-request) on a compatible Embedded Debug target and verify the resulting UI. |
| “Why does Save fail?” | [Trace the XHR](https://rnbox.dev/docs/network/), check the masked response fields and locate the call site. |
| “Where is this field rendered?” | [Inspect the native tree](https://rnbox.dev/docs/native/) and follow the React owner chain to a source location. |
| “Why is typing slow?” | [Record React commits](https://rnbox.dev/docs/performance/) during the same interaction before and after a change. |
| “Did the fix work?” | [Repeat the failing steps](https://rnbox.dev/docs/verify/) and wait for the expected UI state. |

## Installation

Use Node 26 or newer and the app’s package manager. [Copy the install prompt](https://rnbox.dev/#install) or run `npm install -D rnbox` in the app directory. Use a build with the `rnbox/metro` export.

Wrap the final Metro config once. For example, append this line after the existing CommonJS export.

```js
module.exports = require('rnbox/metro').withRNBox(module.exports);
```

Sync native dependencies, restart local Metro, rebuild Debug and launch the app. Check the running target from the same checkout.

```sh
./node_modules/.bin/rnbox status --json
./node_modules/.bin/rnbox inspect --json
```

The CLI includes `@rnbox/client`. Add matching `@rnbox/test` or `@rnbox/performance` development dependencies for joint assertions or React measurements. See [setup](docs/EMBEDDED-SETUP.md) for bare RN, Expo development builds, missing configs, ESM and production installs without devDependencies. Expo Go cannot load the native module.

## Compatibility and limits

**Embedded** keeps the app’s runtime, native modules and storage. One local Debug app connects automatically. With multiple targets specify `--target <id>`. Check [live capabilities](https://rnbox.dev/docs/capabilities/) before acting.

- Work locally with synthetic data. Ordinary text and masked request history can be visible from startup. Keep Debug builds and output private.
- Check physical gestures, keyboard behavior and system dialogs on a device.
- For multiple runtimes, use the [RNBox host](docs/BUILD.md). Sessions share a native process, files, cookies and network access.

## Development

Run `npm test` to build the workspaces and run the Node.js tests. Device checks are separate. See the [architecture](ARCHITECTURE.md) and [session protocol](PROTOCOL.md).

## License

[MIT](LICENSE)
