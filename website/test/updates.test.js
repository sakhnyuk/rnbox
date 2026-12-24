import assert from "node:assert/strict";
import test from "node:test";
import { names } from "../../.github/scripts/release.mjs";
import { evaluateUpdates } from "../../dist/src/updates/evaluate.js";
import { readInstalledPackages } from "../../dist/src/skills/index.js";
import { stableManifest, verifyRelease } from "../scripts/updates.mjs";

const manifest = stableManifest();
const cli = manifest.packages.find((p) => p.name === "rnbox");
const version = cli.version;

test("stable includes the four matching packages and both CLI protocols", () => {
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.channel, "stable");
  assert.deepEqual(manifest.packages.map((p) => p.name), names);
  for (const pkg of manifest.packages) {
    assert.equal(pkg.version, version);
    assert.equal(pkg.clientRange, pkg.name === "@rnbox/client" ? undefined : version);
  }
  const installed = readInstalledPackages();
  for (const mode of ["embedded", "hosted"]) {
    const bridge = { mode, protocol: cli.protocols[mode] };
    const report = evaluateUpdates({ installed, bridge }, { state: "fresh", manifest });
    assert.equal(report.bridge.state, "compatible");
    assert.deepEqual(report.items, []);
    assert.deepEqual(report.issues, []);
  }
});

test("deploy requires the built manifest, latest stable GitHub release and all npm latest pins", async () => {
  const github = { tag_name: "v" + version, draft: false, prerelease: false };
  const latest = new Map(names.map((name) => [name, {
    name, version, dependencies: name === "@rnbox/client" ? {} : { "@rnbox/client": version },
  }]));
  const requested = [];
  const request = async (url, options) => {
    assert.equal(options.redirect, "error");
    if (url === "https://api.github.com/repos/sakhnyuk/rnbox/releases/latest")
      return Response.json(github);
    assert.deepEqual(options.headers, {});
    assert.match(url, /^https:\/\/registry\.npmjs\.org\/[^/]+\/latest$/);
    const name = decodeURIComponent(url.split("/").at(-2));
    requested.push(name);
    return Response.json(latest.get(name));
  };
  await verifyRelease(manifest, request);
  assert.deepEqual(requested.sort(), [...names].sort());
  for (const change of [{ draft: true }, { prerelease: true }, { tag_name: "v0.0.0" }]) {
    const invalid = async (url, options) => url.startsWith("https://api.github.com/")
      ? Response.json({ ...github, ...change }) : request(url, options);
    await assert.rejects(verifyRelease(manifest, invalid));
  }
  await assert.rejects(verifyRelease(manifest, async () => new Response(null, { status: 404 })));
  await assert.rejects(verifyRelease({ ...manifest, packages: [cli] }, request));
  const altered = structuredClone(manifest);
  altered.packages.find((p) => p.name === "rnbox").protocols.embedded++;
  await assert.rejects(verifyRelease(altered, request));
  latest.get("@rnbox/client").version = "0.0.0";
  await assert.rejects(verifyRelease(manifest, request));
  latest.get("@rnbox/client").version = version;
  latest.get("@rnbox/test").dependencies["@rnbox/client"] = "^" + version;
  await assert.rejects(verifyRelease(manifest, request));
});
