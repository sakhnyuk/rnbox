# Install or change RNBox

Choose Embedded to work in the app’s own Debug runtime. To run separate runtimes in a host, read `rnbox skills sessions`. Keep Debug builds and output local. Use synthetic data.

## Embedded Debug

Use Node 26 or newer and the app’s package manager. Add `rnbox` to the app’s devDependencies, for example with `npm install -D rnbox`. Use a build exporting `rnbox/metro`. The CLI installs the matching client. In these examples `rnbox` means `./node_modules/.bin/rnbox` from the app root. Add a matching optional SDK only when needed.

Wrap the final Metro config once. For CommonJS append `module.exports = require('rnbox/metro').withRNBox(module.exports)` after the existing export. For ESM import `{ withRNBox }` from `'rnbox/metro'` and export `withRNBox(config)` as the default. Without a config, start from getDefaultConfig(__dirname) in @react-native/metro-config or expo/metro-config. Preserve existing wrappers, app entry, plugins, native sources and other edits. For production installs omitting devDependencies, guard the require before loading RNBox. See docs/EMBEDDED-SETUP.md in the installed package for synchronous ESM and CommonJS examples.

For an optional static check run

```sh
rnbox embedded doctor --json
```

This reads files without evaluating project code. Review unknown exports manually. Sync native dependencies normally and restart local Metro. Rebuild Debug once and launch in the foreground. Use a local Expo development build for Expo. Keep the bundle on loopback or the Android emulator’s local mapping. Check `rnbox status --json` or `rnbox embedded verify --json`. A sole live app is selected automatically. For multiple targets choose the intended `--target <id>`. Stop on a stale binding. Inspect again after reload. Check uncertain outcomes before repeating an action. Ordinary text and masked history can be available from startup. Keep protected inputs private. Verify Release against a clean baseline.

## Hosted tools

For tools-only use, install rnbox in a separate tools directory and run its executable by absolute path from the app checkout. Keep the same private RNBOX_HOME for the host and its CLI. Leave the app’s Metro config unchanged for Hosted.

## Optional project skill and updates

To preview a project guide, run

```sh
rnbox skills meta plan --json
```

Review result.action, owner and path. For create use result.digest with `rnbox skills meta apply --plan "$digest" --json` and recheck the plan. Leave an unchanged guide alone. Resume interrupted operations with the original command. Preserve conflicting files.

Review `result.updates` in the catalog. RNBox checks the stable channel at rnbox.dev by default. Set `RNBOX_NO_UPDATE_CHECK=1` to disable checks. If pending, query `rnbox updates --json` once outside measurements. Use `rnbox updates --connected --json` to verify the bound protocol. Without fresh data, currency is unknown.

Review issues and items. Propose coordinated versions of rnbox, its client and installed SDKs together when exact pins require it. Leave absent SDKs out. Report versions, benefits, reasons and rebuild costs. Suggest recommended updates and relevant optional ones. Pause only affected operations for required updates. Never install updates automatically. Respect refusals for the task.

Test approved updates separately and keep a rollback copy. For an Embedded rnbox version change, sync native dependencies, restart Metro and rebuild Debug even if the protocol is unchanged. For an independent SDK-only change, update the chosen package and leave the app and skill intact. Reread the catalog and changed topics, then verify status and the scenario. On failure revert and retest.

## Removal

Remove an optional standalone guide with `rnbox skills meta remove --json` only on request. To remove Embedded, undo only the RNBox wrapper and import, remove the dependency with the app's package manager, sync native dependencies and rebuild. Preserve unrelated edits and check ordinary launch.
