# Changelog

## 0.3.1

- Run `rnbox --version` or `rnbox -v` to print the installed CLI version without starting Metro.
- RNBox now checks [stable release metadata](https://rnbox.dev/updates/stable.json) in the background and compares versions locally. Successful checks are cached for a day. Set `RNBOX_NO_UPDATE_CHECK=1` to disable checks. RNBox never installs updates automatically.
- `rnbox updates --json` now recognizes matching releases of the CLI, client and installed SDKs that need to move together. Add `--connected` to check the live protocol and rebuild guidance.
- The [compatibility guide](https://rnbox.dev/docs/compatibility/) now covers iOS and Android build checks, Fast Refresh and full Metro reloads.

When upgrading from 0.3.0, update `rnbox` and any installed RNBox SDKs together. For Embedded, sync native dependencies, restart Metro and rebuild Debug.

## 0.3.0

**Breaking change for Embedded.** [Install RNBox](https://rnbox.dev/docs/install/) as a dev dependency in your Expo or React Native app. Wrap your final Metro config with `withRNBox` from `rnbox/metro`, sync native dependencies and rebuild Debug. The native bridge autolinks. The old patch installer and its `apply` and `remove` commands are gone.

- Start your usual local Metro server and launch Debug. The CLI and SDK connect automatically. Use `--target` to choose between running apps.
- Keep your own entry point, dynamic Expo config and Metro wrappers. Running `expo prebuild --clean` no longer requires a separate RNBox repair step.
- Inspect recent fetch and XHR requests from startup, including masked URLs, available body fields and application callers. Expo fetch response details appear when the app reads the body as text or JSON.
- Trace a press to an XHR request and inspect native network timings where supported. Ordinary request history works without a recording or network policy.

Use a trusted local environment and synthetic data. Keep Debug builds and output private. [Check compatibility](https://rnbox.dev/docs/compatibility/) and verify Release separately.

## 0.2.0

RNBox Embedded now works in local [Expo Router development builds](https://rnbox.dev/docs/compatibility/) on SDK 58. SDK 59 beta support is experimental.

- Use the existing installer with Android Gradle, iOS CocoaPods or SDK 59 Swift Package Manager. A local Expo config plugin reapplies the Debug bridge during prebuild.
- Inspect native views, trace JSX and exercise app handlers in your development client. Metro instrumentation stays on the selected Debug platform.
- Start with a static `app.json`, `expo-dev-client` and standard Expo Metro and Babel settings. Expo Go, custom transformers and extended network tracing are outside this profile.

[Install RNBox](https://rnbox.dev/docs/install/) with Node 26 and npm 11. Keep the original tools and private home for removal before switching an existing installation.

## 0.1.0

First public release of the RNBox CLI and TypeScript SDKs. Start with the [install prompt](https://rnbox.dev/#install) in a trusted bare React Native project. Use Node 26 and npm 11.

- `rnbox` checks your project, plans Debug changes, verifies the connected app and removes the bridge. Inspect native views, locate JSX, invoke handlers and check the resulting UI. Hosted sessions are available for separate runtimes.
- `@rnbox/client` supplies the shared application types and transport. Inspect XHR metadata by default when network access is granted. Detailed capture requires a route policy and an explicit recording.
- `@rnbox/test` checks multiple conditions in one snapshot and reports failed assertions.
- `@rnbox/performance` records React commits and compares repeated scenarios. Debug measurements cannot establish device FPS.

### Compatibility and limits

The tested Embedded setup uses React Native 0.88.2 with Hermes and Fabric on Android 16 and iOS 27 arm64 virtual devices. Check [compatibility](https://rnbox.dev/docs/compatibility/) and live capabilities for your project.

Press attribution and native network timing are experimental and require separate grants. An observed React commit after a response does not establish causality. Use synthetic data and keep Debug artifacts and connection keys private. Verify Release separately.
