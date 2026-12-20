import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { tasks, buildPrompt } from "../src/prompt.js";

const template = readFileSync(
  new URL("../src/install.txt", import.meta.url),
  "utf8",
);
for (const [task, instruction] of Object.entries(tasks)) {
  test(
    task +
      " requests the selected capabilities with text access disabled by default",
    () => {
      const prompt = buildPrompt(template, { task, path: "" });
      assert.ok(prompt.includes(instruction));
      assert.match(prompt, /absolute path to RNBox/);
      assert.match(prompt, /Keep text access off/);
      assert.doesNotMatch(prompt, /I authorize/);
      assert.match(prompt, /skills install/);
      assert.match(prompt, /Release build/);
    },
  );
}
test("a path is literal and test-data access is opt-in", () => {
  const path = "/Users/dev/RNBox [task] $&";
  const prompt = buildPrompt(template, { task: "All", path, consent: true });
  assert.ok(prompt.includes(path));
  assert.match(prompt, /I authorize --test-data/);
  assert.doesNotMatch(prompt, /Keep text access off/);
});
