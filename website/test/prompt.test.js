import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildPrompt, tasks } from "../src/prompt.js";

const template = readFileSync(new URL("../src/install.txt", import.meta.url), "utf8");
for (const [task, goal] of Object.entries(tasks)) {
  test(task + " uses the app-local Debug workflow", () => {
    const prompt = buildPrompt(template, { task });
    assert(prompt.includes(goal));
    for (const step of ["devDependency", "withRNBox", "rnbox/metro", "./node_modules/.bin/rnbox",
      "local Metro", "rebuild Debug", "status --json", "capabilities", "synthetic data"])
      assert(prompt.includes(step), step);
    assert.equal(prompt.includes("@rnbox/performance"), ["Performance", "All"].includes(task));
    assert.doesNotMatch(prompt, /\[(task|sdk|consent|setup)\]|RNBOX_SOURCE|--test-data|embedded (plan|apply|pair|start)|0\.2\.0/);
  });
}
