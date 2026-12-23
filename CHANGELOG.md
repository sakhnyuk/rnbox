# Changelog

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
