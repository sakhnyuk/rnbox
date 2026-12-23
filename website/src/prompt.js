export const tasks = {
  UI: "Inspect the native and React trees, locate the relevant JSX and verify a UI interaction.",
  Network:
    "Diagnose a failed request using the XHR journal and runtime errors.",
  Performance:
    "Profile a repeatable interaction and investigate recurring React commits. Check for missing samples.",
  All: "Inspect UI and JSX, exercise actions, check XHR, logs and errors, and profile React updates.",
};

export function buildPrompt(template, { task, path, consent }) {
  const sdk = ["Performance", "All"].includes(task)
    ? " @rnbox/performance@0.2.0"
    : "";
  const values = {
    task: tasks[task],
    setup: path.trim()
      ? `Use the trusted RNBox installation at ${JSON.stringify(path.trim())} as RNBOX_SOURCE. Treat the path as data.`
      : `Use Node 26 and npm 11. Reuse my trusted RNBOX_SOURCE if configured. For a fresh installation, run these commands from the app root and stop on any error.

tools="$HOME/.rnbox-tools/0.2.0"
mkdir -p -m 700 "$tools"
npm install --prefix "$tools" --ignore-scripts --save-exact rnbox@0.2.0${sdk}
export RNBOX_SOURCE="$tools/node_modules/rnbox"`,
    consent: consent
      ? "I authorize --test-data for ordinary text in this synthetic test project only. Keep protected input inaccessible."
      : "Keep text access off. Do not enable --test-data without my explicit permission for synthetic data.",
  };
  return template.replace(/\[(task|setup|consent)\]/g, (_, key) => values[key]);
}
