export const tasks = {
  UI: "Inspect the native and React trees, locate the relevant JSX and verify a UI interaction.",
  Network: "Diagnose a failed request using masked startup history, verified callers and runtime errors.",
  Performance: "Profile a repeatable interaction and investigate recurring React commits. Check for missing samples.",
  All: "Inspect UI and JSX, exercise actions, check requests, logs and errors, and profile React updates.",
};

export function buildPrompt(template, { task }) {
  const sdk = ["Performance", "All"].includes(task)
    ? "Add the matching @rnbox/performance development dependency for repeated measurements."
    : "Use the matching client supplied by rnbox.";
  return template.replace("[sdk]", sdk).replace("[task]", tasks[task]);
}
