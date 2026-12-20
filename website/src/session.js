// Illustrative transcript based on test/emb-e2e-draft.ts. Times are editorial.
const fill = 'fill --test-id title --text "My draft"';
const wait = "wait --test-id discard";
export const characterMs = 19;
export const duration = 20000;
export const chapters = [
  [0, "Inspect"],
  [4700, "Reproduce"],
  [9800, "Fix"],
  [13500, "Verify"],
];
export const events = [
  [0, "cmd", "inspect"],
  [700, "node", 'TextInput   testID="title"'],
  [1500, "cmd", "react --test-id title"],
  [2400, "jsx", "Editor → TextInput"],
  [3250, "note", "I’ll enter a title and check for Reset."],
  [4700, "cmd", fill],
  [6050, "ok", 'title = "My draft"'],
  [6650, "cmd", wait],
  [8200, "error", "Timeout · Reset button missing"],
  [8750, "note", "The title changed, but Reset stayed hidden."],
  [9800, "file", "src/Editor.tsx"],
  [10300, "minus", "− {!!drafts[key] && saving && ("],
  [10700, "plus", "+ {!!drafts[key] && !saving && ("],
  [11700, "refresh", "Fast Refresh · Editor.tsx"],
  [12600, "note", "I’ll repeat the test with a fresh draft."],
  [13500, "cmd", fill],
  [15100, "cmd", 'wait --test-id title --value "My draft"'],
  [16300, "ok", "Title preserved"],
  [16900, "cmd", wait],
  [18100, "ok", "Reset button visible"],
  [18900, "summary", "Both checks passed"],
];
export function screenAt(time) {
  const entered = (time >= 5900 && time < 12600) || time >= 14700;
  return {
    entered,
    reset: entered && time >= 11700,
    focus:
      time < 5900
        ? "title"
        : time < 8200
          ? "waiting"
          : time < 11700
            ? "missing"
            : time < 12600
              ? "refresh"
              : time < 16900
                ? "title"
                : "reset",
    inspecting: time >= 700 && time < 4700,
  };
}

export const verify = {
  name: "Verify",
  previewTime: 3400,
  task: "Find and fix the missing reset button.",
  duration,
  chapters,
  events,
  screenAt,
  linkAt: (time) => (time >= 2400 && time < 4700 ? "phone" : null),
};

// Condensed React branch and source location from the Relay draft check.
// The native outlines illustrate the view hierarchy, not measured coordinates.
export const inspect = {
  name: "Inspect",
  previewTime: 11400,
  task: "Find the JSX behind the draft title.",
  duration: 15000,
  chapters: [
    [0, "Screen"],
    [2300, "Native"],
    [5400, "React"],
    [9200, "JSX"],
  ],
  events: [
    [0, "note", "I’ll trace the title field back to its source."],
    [800, "cmd", "inspect --json"],
    [2300, "node", 'TextInput   testID="title"'],
    [2900, "node", 'TextInput   testID="notes"'],
    [3600, "note", "I’ll look up the React component for title."],
    [5400, "cmd", "react --test-id title"],
    [6300, "branch", "Editor"],
    [7000, "branch", "└─ TextInput"],
    [8000, "note", "Editor renders the selected input."],
    [9200, "cmd", "owners --test-id title"],
    [10200, "jsx", "TextInput"],
    [11300, "sourceCode", '<TextInput testID="title" … />'],
    [13100, "ok", "Matched the title field to its JSX."],
  ],
  screenAt(time) {
    return {
      focus: time < 800 ? "idle" : "title",
      layer:
        time < 2300 || time >= 12500
          ? "phone"
          : time < 6300
            ? "native"
            : "react",
      inspecting: time >= 800 && time < 12500,
    };
  },
  linkAt: (time) =>
    time < 10200
      ? null
      : time < 12500
        ? "react"
        : time < 13000
          ? null
          : "phone",
};

// Relay's FAIL_ONCE fixture rejects the first update to an existing task.
// The journal is cumulative. No URL or response body is exposed by RNBox.
const pressSave = "press --test-id save";
const readXHR = "network --json";
export const network = {
  name: "Network",
  previewTime: 5800,
  task: "Why didn’t my task save?",
  duration: 16000,
  chapters: [
    [0, "Save"],
    [3400, "Trace"],
    [8100, "Retry"],
    [11600, "Confirm"],
  ],
  events: [
    [0, "note", "I’ll save the edit and check the XHR log."],
    [800, "cmd", pressSave],
    [3400, "cmd", readXHR],
    [4200, "failedRequest", "PATCH"],
    [5550, "note", "The server returned 503. I’ll retry once."],
    [8100, "cmd", pressSave],
    [11600, "cmd", readXHR],
    [12400, "previousRequest", "PATCH"],
    [12900, "savedRequest", "PATCH"],
    [14100, "summary", "The retry succeeded with HTTP 200."],
  ],
  screenAt(time) {
    const retry = time >= 8800;
    const start = retry ? 8800 : 1500;
    const progress = Math.max(0, Math.min(1, (time - start) / 1600));
    const status =
      time < start
        ? "ready"
        : progress < 1
          ? "pending"
          : retry
            ? "saved"
            : "failed";
    return {
      focus: "networkPhone",
      request: { status, retry, progress },
      layer: (time >= 1800 && time < 7400) || time >= 9100 ? "xhr" : "phone",
    };
  },
  linkAt: (time) =>
    time >= 12900
      ? "savedRequest"
      : time >= 4200 && time < 7400
        ? "failedRequest"
        : null,
};

// Synthetic commits for a single fill. Both tracks use the same observation
// window. Their spacing is illustrative and does not represent device timings.
const before = [620, 990, 1370, 1750, 2130, 2510, 2890];
const after = before.slice(0, 2);
const windowMs = 3000;
const firstFill = 2600;
const secondFill = 13900;
const startProfile = "profile start";
const stopProfile = "profile stop --json";

function track(offsets, elapsed) {
  const commits = offsets.filter((offset) => offset <= elapsed);
  return {
    marks: commits.map((offset) => offset / windowMs),
    progress: Math.min(1, Math.max(0, elapsed / windowMs)),
    pulse: commits.length > 0 && elapsed - commits.at(-1) < 150,
  };
}

export const performanceDemo = {
  name: "Performance",
  caption: "Simulated profile",
  previewTime: 18700,
  task: "Why does the editor keep rendering?",
  duration: 20000,
  chapters: [
    [0, "Record"],
    [5600, "Analyze"],
    [8500, "Fix"],
    [12100, "Retest"],
  ],
  events: [
    [0, "cmd", startProfile],
    [700, "note", "I’ll enter a title once, then wait."],
    [1500, "cmd", fill],
    [5600, "cmd", stopProfile],
    [6350, "baseline", `React · ${before.length} commits`],
    [7100, "note", "Editor keeps rendering after one input."],
    [8300, "note", "The effect kept updating its own dependency."],
    [9250, "file", "src/Editor.tsx · useEffect"],
    [9640, "sourceCode", "setPreview({ title })"],
    [10000, "minus", "− [title, preview]"],
    [10450, "plus", "+ [title]"],

    [11600, "refresh", "Fast Refresh · fresh draft"],
    [12100, "cmd", startProfile],
    [12800, "cmd", fill],
    [16900, "cmd", stopProfile],
    [17600, "retest", `React · ${after.length} commits`],
    [18400, "summary", "Same input. The repeated updates stopped."],
  ],
  screenAt(time) {
    const fresh = time >= 11600;
    const elapsed = time - (fresh ? secondFill : firstFill);
    const recording = elapsed >= 0 && elapsed < windowMs;
    return {
      focus: "profilePhone",
      entered: elapsed >= 0,
      layer: elapsed >= 0 ? "profile" : "phone",
      profile: {
        before: track(before, time - firstFill),
        after: track(after, time - secondFill),
        fresh,
        recording,
      },
    };
  },
  linkAt: (time) =>
    time >= 17600 ? "retest" : time >= 6350 && time < 8500 ? "baseline" : null,
};
