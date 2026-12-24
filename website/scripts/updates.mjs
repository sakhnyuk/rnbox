import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { SESSION_VERSION } from "@rnbox/client";
import { releasePackages } from "../../.github/scripts/release.mjs";
import { helloSchema } from "../../dist/src/protocol.js";
import { releaseManifest } from "../../dist/src/updates/evaluate.js";

export function stableManifest() {
  const { manifests, version } = releasePackages();
  return releaseManifest.parse({
    schemaVersion: 1,
    channel: "stable",
    packages: manifests.map(({ name, dependencies }) => ({
      name, version, reason: "maintenance",
      ...(name !== "@rnbox/client" && { clientRange: dependencies["@rnbox/client"] }),
      ...(name === "rnbox" && {
        protocols: { embedded: SESSION_VERSION, hosted: helloSchema.shape.version.value },
      }),
    })),
  });
}

// Manual deploys also build from main, which may be ahead of the public release.
export async function verifyRelease(manifest, request = fetch) {
  assert.deepEqual(manifest, stableManifest(), "Unexpected stable channel contents");
  async function get(url, headers = {}) {
    const response = await request(url, { headers, redirect: "error", signal: AbortSignal.timeout(20000) });
    assert(response.ok, url + " returned " + response.status);
    return response.json();
  }

  const release = await get("https://api.github.com/repos/sakhnyuk/rnbox/releases/latest",
    process.env.GH_TOKEN ? { Authorization: "Bearer " + process.env.GH_TOKEN } : {});
  assert.equal(release.draft, false);
  assert.equal(release.prerelease, false);
  assert.equal(release.tag_name, "v" + manifest.packages[0].version, "Unexpected latest GitHub release");
  for (const { name, version, clientRange } of manifest.packages) {
    const pkg = await get("https://registry.npmjs.org/" + name.replace("/", "%2f") + "/latest");
    assert.equal(pkg.name, name);
    assert.equal(pkg.version, version, "Unexpected npm latest for " + name);
    assert.equal(pkg.dependencies?.["@rnbox/client"], clientRange, "Unexpected client pin for " + name);
  }
}

if (import.meta.main) {
  const path = "dist/updates/stable.json";
  switch (process.argv[2]) {
    case "build":
      mkdirSync("dist/updates", { recursive: true });
      writeFileSync(path, JSON.stringify(stableManifest()) + "\n");
      break;
    case "verify":
      await verifyRelease(JSON.parse(readFileSync(path, "utf8")));
      break;
    default:
      throw Error("Expected build or verify");
  }
}
