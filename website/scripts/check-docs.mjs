// Run after the repository and website builds. No app or device is needed.
import assert from "node:assert/strict";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  existsSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { parse } from "../../dist/src/app-cli/parse.js";
import { stableSource } from "../../dist/src/updates/source.js";
import { stableManifest } from "./updates.mjs";

const read = (path) => readFileSync(path, "utf8");
assert.deepEqual(JSON.parse(read("dist" + new URL(stableSource).pathname)), stableManifest());
const index = read("dist/llms.txt");
const temp = mkdtempSync("dist/check-");
const examples = [];
let parsed = 0;
try {
  mkdirSync(temp + "/node_modules");
  symlinkSync(resolve(".."), temp + "/node_modules/rnbox", "dir");
  const pages = readdirSync("dist/docs").filter((file) => file.endsWith(".md"));
  assert.ok(pages.length);
  for (const file of pages) {
    const body = read("dist/docs/" + file);
    assert.doesNotMatch(body, /RNBOX_SOURCE|embedded (plan|apply|remove|pair|start|stop|policy)\b|--capture details|--network-policy/, file);
    assert.ok(index.includes("](/docs/" + file + ")"), file);
    const html = read(
      "dist/docs/" +
        (file === "overview.md" ? "" : file.slice(0, -3) + "/") +
        "index.html",
    );
    assert.ok(html.includes('href="/docs/' + file + '"'), file);
    for (const [, href] of body.matchAll(/\]\((\/[^)]*)\)/g)) {
      const path = new URL(href, "https://rnbox.test").pathname;
      assert.ok(
        existsSync("dist" + path + (path.endsWith("/") ? "index.html" : "")),
        href,
      );
    }
    for (const [, snippet] of body.matchAll(/```ts\n([\s\S]*?)```/g)) {
      const path = temp + "/" + file + ".mts";
      const context = snippet.startsWith("import")
        ? ""
        : "import type {AppClient} from 'rnbox';\ndeclare const app: AppClient;\n";
      writeFileSync(path, context + snippet);
      examples.push(path);
    }
    for (const [, snippet] of body.matchAll(/```sh\n([\s\S]*?)```/g)) {
      for (const line of snippet.split("\n")) {
        const cmd = line.split(" | ").at(-1);
        if (
          !/^rnbox (?:status|inspect|react|press|wait|owners|fill|profile|network|logs|errors)\b/.test(
            cmd,
          )
        )
          continue;
        const args = cmd
          .match(/'[^']*'|"[^"]*"|\S+/g)
          .slice(1)
          .map((token) =>
            token
              .replace(/^['"]|['"]$/g, "")
              .replace("$CURSOR", "1")
              .replace("$HISTORY", "fbf326bb-d8f8-47c1-a792-a71d73046d77"),
          );
        assert.ok(parse(args), line);
        parsed++;
      }
    }
  }
  assert.ok(examples.length);
  execFileSync(
    "../node_modules/.bin/tsc",
    [
      "--ignoreConfig",
      "--noEmit",
      "--module",
      "NodeNext",
      "--target",
      "es2022",
      "--strict",
      "--skipLibCheck",
      ...examples,
    ],
    { stdio: "inherit" },
  );
  console.log(
    pages.length +
      " pages, " +
      examples.length +
      " TypeScript snippets, " +
      parsed +
      " application commands",
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
