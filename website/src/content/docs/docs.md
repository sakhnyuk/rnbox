---
title: RNBox overview
description: Choose a workflow for debugging a running React Native app.
---

RNBox lets a coding agent inspect a running React Native app, trace a native field to JSX and check what changed after an action. The agent works through the CLI or a TypeScript client. You can leave the DevTools window closed.

## Start with your own app

1. [Install with your agent](/docs/install/) in a trusted React Native or Expo Router checkout.
2. [Run your first check](/docs/first-check/) against a Debug build.
3. [Verify the fix](/docs/verify/) by repeating the same steps from the same initial state.

**Embedded** adds a Debug bridge to your app. Your runtime, native modules and storage stay in place. Use [Hosted sessions](/docs/sessions/) when you specifically need the RNBox host, multiple runtimes or PNG comparisons.

## Choose a question

| Question | Start here |
| --- | --- |
| Which component rendered this input? | [Native views](/docs/native/) → [JSX source](/docs/jsx/) |
| Why did Save fail? | [Network requests](/docs/network/) and [runtime errors](/docs/logs/) |
| Why does the editor keep updating? | [React tree](/docs/react/) and [commit profiles](/docs/performance/) |
| Did the fix work? | [Actions](/docs/actions/) and [joint assertions](/docs/verify/) |

The examples use Relay, a task editor. Replace its test IDs with IDs from your app. The [interactive walkthroughs](/#demo) simulate agent sessions. Their timings are illustrative.

## Give the agent context

Use **Copy for agent** to copy a page as Markdown. The [agent index](/llms.txt) links to every guide. For version-specific instructions, use the local CLI (`./node_modules/.bin/rnbox` from the app root) and read the relevant topic with `rnbox skills debug`, `rnbox skills e2e` or `rnbox skills performance`.
