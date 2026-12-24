# Agent prompt for a local Debug app

Set up RNBox in this React Native app and use it to complete the task below.

Use Node 26 or newer and this app’s package manager. Add rnbox as a devDependency if needed. Add optional matching SDKs only when the task needs them. Check that the installed build exports rnbox/metro. Use the local executable from the app root, normally ./node_modules/.bin/rnbox. Read skills --json and skills install.

Wrap the final Metro config once with withRNBox from rnbox/metro. Keep existing wrappers. If the config is missing, start with the normal React Native or Expo default. If production omits development dependencies, guard resolution before loading RNBox. Preserve the app entry, native sources, plugins and unrelated edits. Do not run a clean prebuild in this checkout.

Sync native dependencies normally, restart local Metro, rebuild Debug once and launch in the foreground. For Expo use a local development build. Run status --json and check the live target and capabilities. Select the intended target explicitly if ambiguous. Stop on a lost binding. Use synthetic data, protect sensitive inputs and keep app output private.

Inspect the app and locate a relevant JSX component. Verify a safe interaction by checking the resulting UI.

Check the result independently. Report what you verified, any changes and remaining limits. Inspect uncertain outcomes before repeating an action.
