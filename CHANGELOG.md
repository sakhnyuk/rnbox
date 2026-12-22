# Changelog

## 0.1.0

First public release of the RNBox CLI and TypeScript SDKs. Start with the [install prompt](https://rnbox.dev/#install) in a trusted bare React Native project. Use Node 26 and npm 11.

- `rnbox` checks your project, plans Debug changes, verifies the connected app and removes the bridge. Inspect native views, locate JSX, invoke handlers and check the resulting UI. Hosted sessions are available for separate runtimes.
- `@rnbox/client` supplies the shared application types and transport. Inspect XHR metadata by default when network access is granted. Detailed capture requires a route policy and an explicit recording.
- `@rnbox/test` checks multiple conditions in one snapshot and reports failed assertions.
- `@rnbox/performance` records React commits and compares repeated scenarios. Debug measurements cannot establish device FPS.

### Compatibility and limits

The tested Embedded setup uses React Native 0.88.2 with Hermes and Fabric on Android 16 and iOS 27 arm64 virtual devices. Check [compatibility](https://rnbox.dev/docs/compatibility/) and live capabilities for your project.

Press attribution and native network timing are experimental and require separate grants. An observed React commit after a response does not establish causality. Use synthetic data and keep Debug artifacts and connection keys private. Verify Release separately.
