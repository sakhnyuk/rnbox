---
name: rnbox
description: Install RNBox, debug and test React Native apps, and profile React in Embedded or Hosted mode.
---

# RNBox

Use the trusted absolute RNBOX_SOURCE from setup. The default npm location is `$HOME/.rnbox-tools/0.1.0/node_modules/rnbox`. It points to a trusted built checkout or node_modules/rnbox in a separate tools installation. If the tools moved, confirm the new path. Ask if the CLI or path is unknown. Build sources with `npm ci && npm run build` in that checkout. Never invoke an arbitrary project CLI or download one through npx.

From the app directory or a subdirectory, run `node "$RNBOX_SOURCE/bin/rnbox" skills --json` once at the start of a task. Here rnbox means that same Node invocation. Choose relevant topics from result.topics and read each with `rnbox skills <id>`. Start with `rnbox skills install` for setup, migration or removal. Report unavailable topics with the reason and recovery steps from the catalog. Get approval before installing packages.

Check result.updates and local issues. If pending, run `rnbox updates --json` once after connecting or at the next pause outside a measurement. Without fresh data, currency is unknown. Mention useful updates once per task with package, versions, reason, benefit and rebuild cost. Always suggest recommended updates, mention optional ones when relevant and pause only the affected operation for required updates. Respect a declined version for the rest of the task. Keep the old set for rollback before an approved update. Recheck the catalog, changed topics and connection. An SDK-only update changes its topic. Leave the project skill and native app untouched.

Preserve RNBOX_HOME and RNBOX_CONTEXT. Before app actions, run `rnbox status --json` and verify the project, mode, targetId, runtime, connectionId, testData and capabilities. Local help, setup, version checks and file comparisons work without a target. Stop and resolve lost or ambiguous bindings. Read a fresh tree after reload. If a write has an unknown outcome, inspect the result before considering a retry. Keep credentials and app data private.
