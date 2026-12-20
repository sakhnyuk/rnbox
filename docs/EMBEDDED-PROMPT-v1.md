# Install RNBox with a coding agent

Replace the task and path, then paste this into the agent working in your app.

```text
My task is [describe the bug or check]. Work in this trusted bare React Native app.
Set RNBOX_SOURCE to [absolute path to RNBox]. If the source checkout is unbuilt,
run npm ci && npm run build there with Node 26 and npm 11. Skip that for a built package.
Run node "$RNBOX_SOURCE/bin/rnbox" skills --json and read the install topic with the
same CLI. If unavailable, consult docs/EMBEDDED-SETUP.md in that directory.
Suggest useful updates once. Wait for my approval before updating anything.

Check dependencies, Metro, native entry points and devices. Show the exact plan
with the minimum operations for my task. Apply it only to Debug. Keep text access
off unless I explicitly approve synthetic data. Stop the affected step if the target
is ambiguous or the layout unsupported. Preserve normal startup.

Verify the binding and live capabilities. Reproduce the bug, locate its JSX and
repeat the same check after fixing it. Compare a full Release build with a clean
baseline and verify that instrumentation, keys and connections are absent.
Leave the project skill for future sessions and explain how to stop and remove
RNBox. Separate observed results from limitations. Keep source, keys and Debug
artifacts private.
```
