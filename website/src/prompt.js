export const tasks = {
  UI: "Inspect the native and React trees, locate the relevant JSX and verify a UI interaction.",
  Network:
    "Diagnose a failed request using the XHR journal and runtime errors.",
  Performance:
    "Profile a repeatable interaction and investigate recurring React commits. Check for missing samples.",
  All: "Inspect UI and JSX, exercise actions, check XHR, logs and errors, and profile React updates.",
};

export function buildPrompt(template, { task, path, consent }) {
  const values = {
    task: tasks[task],
    path: path.trim()
      ? JSON.stringify(path.trim())
      : "[absolute path to RNBox]",
    consent: consent
      ? "I authorize --test-data for ordinary text in this synthetic test project only. Keep protected input inaccessible."
      : "Keep text access off. Do not enable --test-data without my explicit permission for synthetic data.",
  };
  return template.replace(/\[(task|path|consent)\]/g, (_, key) => values[key]);
}
