# RNBox architecture

The [application client](src/app/client.ts) and CLI expose a common set of operations. Each adapter reports the capabilities of the live target. The [registry](src/app/registry.ts) resolves projects and explicit bindings. An ambiguous or lost binding stops the operation. Each target can support a different set of operations.

## Embedded

The app owns the runtime, native modules, storage and mounted surface. The [Metro wrapper](metro.cjs) composes the existing config and mounts a [local host](src/embedded-cli/metro-host.ts). The [Embedded adapter](src/app/embedded.ts) discovers this checkout’s live targets over [local IPC](packages/client/src/session-channel.ts). The CLI and SDK select a sole target automatically. App transport uses the same Metro port as the Debug bundle.

[Android](android/src/debug/java/dev/rnbox/embedded/RNBoxEmbedded.kt) and [iOS](ios/RNBoxEmbedded.mm) validate ownership of the mounted surface and recheck the target on the UI thread before acting. Backgrounding, replacement or reload can invalidate references. Secure inputs stay protected.

The [bootstrap](src/devtools/embedded-bootstrap.cjs) installs Debug instrumentation. The [network observer](src/devtools/network-session.cjs) retains bounded masked history from startup. Optional tracing records additional evidence for supported requests. Check [the protocol](PROTOCOL.md) and [Release isolation](docs/EMBEDDED-SETUP.md).

## Hosted

1. The [builder](src/build/service.ts) checks the project, tools and native dependencies. [Host selection](src/build/hosts.ts) chooses a Managed template or integrates the host into a copy of the native app.
2. `start --platform` launches a [daemon](src/daemon.ts) with a private Unix socket. The installed host connects over [WebSocket](src/transport.ts) and confirms the platform and build key. Each server owns one active host run.
3. Session creation checks resource requirements and build compatibility before acquiring [Metro](src/metro.ts). Distinct real project paths have separate ports and caches. Sessions in the same directory share edits.
4. Each session gets a Hermes runtime and Fabric surface. [Android](host/README.md) uses a ReactHost and Fragment. [iOS](host/ios/README.md) uses an RCTHost and UIWindow. Hidden surfaces stay mounted.

### Command lifecycle

The client sends a validated [command](src/commands.ts) over the local socket. [HostRun](src/host-run.ts) associates replies and Metro processes with one connection. The [session model](src/sessions.ts) enforces addresses, generations, capabilities and deadlines. The [window queue](src/window.ts) coordinates showing, pinning, screenshots and external access. Hidden inspection requires no window transfer.

A handler invocation, a change in the tree and a physical interaction provide different evidence. Inspect uncertain outcomes before retrying. [Diagnostics](src/diagnostics/history.ts) and [screenshots](src/visual/README.md) complement the [session protocol](PROTOCOL.md).

### Isolation

The host shares its process, files, network, cookies and linked MMKV. The session AsyncStorage adapter provides a narrower guarantee. Require it explicitly when needed. See [resource isolation](docs/SESSIONS.md#resource-isolation).
