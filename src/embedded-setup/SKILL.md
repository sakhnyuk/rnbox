---
name: rnbox
description: Install RNBox, debug and test React Native apps, and profile React in Embedded or Hosted mode.
---

# RNBox

From the app root run `./node_modules/.bin/rnbox skills --json` once at the start of a task. Here rnbox means that installed executable. For tools-only Hosted use the selected tools executable from the same working directory. Choose relevant topics from result.topics and read each with `rnbox skills <id>`. Use `rnbox skills install` for setup or removal. Report unavailable topics with their recovery steps. Confirm package changes first.

Check result.updates and local issues. If pending, run `rnbox updates --json` once after connecting or at the next pause outside a measurement. Without fresh data, currency is unknown. Mention useful updates once per task with package, versions, reason, benefit and rebuild cost. Always suggest recommended updates, mention optional ones when relevant and pause only the affected operation for required updates. Respect a declined version for the rest of the task. Keep the old set for rollback before an approved update. Recheck the catalog, changed topics and connection. An SDK-only update changes its topic. Leave the project skill and native app untouched.

Keep any existing selection. Before actions run `rnbox status --json` and check project, mode, targetId, runtime, connectionId and capabilities. One live target connects automatically. Resolve ambiguity explicitly. Stop on a lost binding. Inspect again after reload. Check the outcome of an uncertain write before retrying. Keep app data private.
