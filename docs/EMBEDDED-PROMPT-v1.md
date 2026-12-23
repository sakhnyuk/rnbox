# Install RNBox with a coding agent

Replace the task, then paste this into the agent working in your app.

```text
My task is [describe the bug or check]. Work in this trusted React Native app.
For Expo, require RNBox 0.2.0 or later. Check SDK 58 or 59 beta, Expo Router,
dev client and the native project with the install topic. Preserve existing
plugins and native edits. Never run clean prebuild in this checkout.

Use Node 26 and npm 11. Reuse my trusted RNBOX_SOURCE if configured. Otherwise
install rnbox@0.2.0 from npm in a separate private tools directory outside the app
at "$HOME/.rnbox-tools/0.2.0" with --ignore-scripts --save-exact. Add @rnbox/test@0.2.0
for joint assertions or @rnbox/performance@0.2.0 for measurements as needed.
Set RNBOX_SOURCE to the absolute path of node_modules/rnbox in that directory.
If a package is unavailable or there is an installation conflict, stop and explain.
For either layout, never resolve RNBox from npx or a CLI found in the app.
Keep the app dependencies unchanged.

Run node "$RNBOX_SOURCE/bin/rnbox" skills --json and read the install topic with the
same CLI. Suggest useful updates once. Wait for my approval before updating anything.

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
