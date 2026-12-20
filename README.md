# RNBox

Debug and test React Native apps with AI coding agents.

RNBox gives your agent a CLI and a TypeScript API for a running app. It can trace a native view back to the JSX that rendered it, interact with the app and check the result.

[Website](https://rnbox.dev/) · [Docs](https://rnbox.dev/docs/) · [Installation](#installation) · [TypeScript API](docs/APPLICATION.md) · [Hosted sessions](docs/SESSIONS.md)

## What can an agent investigate?

| Ask your agent | What it can check |
| --- | --- |
| “Which request did Save start?” | [Check the action evidence](docs/INSPECTION.md#did-this-press-start-the-request) on a compatible Embedded Debug v4 target and verify the resulting UI. |
| “Why does Save fail?” | [Trace the XHR](packages/client/skills/network.md), check the types of allowed JSON fields and locate the call site. |
| “Where is this field rendered?” | [Inspect the native tree](docs/INSPECTION.md) and follow the React owner chain to a source location. |
| “Why is typing slow?” | [Record React commits](packages/performance/skills/performance.md) during the same interaction before and after a change. |
| “Did the fix work?” | [Repeat the failing steps](packages/test/skills/e2e.md) and wait for the expected UI state. |

## Installation

Installation instructions will be available here when the RNBox packages are published on npm.

## Compatibility and limits

**Embedded** adds a Debug bridge to your app and keeps your runtime, native modules and storage. The tested setup uses React Native 0.88.2, React 19.3.0, Metro 0.87.3, Hermes and Fabric on an Android 16 emulator and an iOS 27 simulator.

- Use synthetic data. Keep Debug builds and connection keys private. Detailed XHR capture requires an explicit policy and a separate recording.
- Programmatic actions invoke app handlers. Verify physical gestures, keyboard behavior and system dialogs on a device.
- For multiple runtimes, use the [RNBox host](docs/BUILD.md). Sessions share a native process, files, cookies and network access. They cannot guarantee independent accounts.

## Development

Run `npm test` to build the workspaces and run the Node.js tests. Device checks are separate. See the [architecture](ARCHITECTURE.md) and [session protocol](PROTOCOL.md).

## License

[MIT](LICENSE)
