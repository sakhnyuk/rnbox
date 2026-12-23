# Release RNBox

## Prepare one release PR

1. Set the root package, all three workspaces and each exact `@rnbox/client` dependency to the same higher stable version. Update the lockfile, installation instructions, skills and website pins. Add a heading such as `## 1.2.3` at the top of the changelog. Its body becomes the GitHub release notes.
2. Run `npm ci`, `npm test`, `node --test .github/scripts/release.test.mjs` and `node --test compatibility/*.test.mjs`. Verify the affected device workflows separately.
3. Merge the release PR as one commit. Wait for CI on that commit before merging another change. The Release workflow checks the successful push to the current head of main and compares the root version with its first parent. A normal push with an unchanged version skips staging.

## Approve the four archives

Open the Release run in GitHub Actions. Once all four Stage jobs succeed, compare the names, versions, latest tag and SHA-1 values in the run summary with **Staged Packages** in your npm account. Inspect the archives as needed. Wait for npm validation to finish. Select the four matching versions and approve them together with 2FA. Review each result before leaving the page.

Each package trusts `sakhnyuk/rnbox` with workflow `release.yml`, environment `npm-staging` and only the stage publish permission. Use `npm trust list <package>` to inspect the binding. The staging jobs use GitHub OIDC and receive no npm token from repository secrets. Do not grant direct publish access.

## Verify and recover

The workflow waits up to 30 minutes for all four versions to become public. It compares registry integrity and downloaded bytes with the build, checks latest and installs both the CLI alone and the full set. Only then does it create the GitHub release for the verified commit and deploy the website.

- If a staging job fails, check the npm queue before retrying. Re-run only failed jobs for missing submissions. Never approve a mismatched archive.
- If the wait expires, finish approval and re-run failed jobs in the original Release run. This preserves the approved commit and digests.
- If deployment fails after the release was created, re-run the failed deployment job. Avoid repeating the entire workflow.
- A manual **Run workflow** on main rebuilds and compares the current checkout with npm. It cannot submit packages, create a release or deploy the site. The rehearsal verifies the downloaded archive against npm, compares the full decompressed tar stream with the rebuild and checks both installs against the downloaded archive's integrity. This allows gzip compression to vary across Node.js builds. Unreleased changes to packaged files will cause a mismatch.
- Automatic releases always require the exact staged `.tgz` bytes, including compression.
