# Dependencies and supply chain

- **Situation:** adding an npm package, `bun install` in CI, lockfile changes in a PR, `postinstall` scripts, `bun audit` or Dependabot alerts, "a popular package was compromised", typosquatting, private `@company/*` packages, Docker base images, GitHub Actions versions.
- **Skip when:** never for a project with dependencies. When to add a package, the update flow, majors, the severity clock, licences and the advisory log: `practices/dependency-management.md` (this file owns the controls it relies on); the CI pipeline itself: `devops/ci-cd.md`.
- **Decision:** the lockfile is committed and installed frozen everywhere; dependency install scripts run only for packages named in `trustedDependencies`; a new direct dependency is a reviewed decision; updates arrive as grouped PRs after a release-age cooldown; CI fails on high or critical advisories in production dependencies; base images and actions are pinned by digest or SHA. The project's existing convention wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any project: committed lockfile, frozen install, no unreviewed install scripts, audit in CI |
| Standard | Production client: new-dependency review, update cooldown, grouped update PRs, private scope config, pinned images |
| Advanced | Several services or regulated clients: SBOM per release, provenance checks, internal registry mirror |

## Rules

### Minimum — always, never cut

- `bun.lock` is committed; CI and production use `bun install --frozen-lockfile`; a PR that changes the lockfile without a matching `package.json` change is questioned in review.
- Bun does not run dependency lifecycle scripts unless the package is in `trustedDependencies` (or Bun's own default list); add a package there only after reading its script. npm and pnpm projects use `--ignore-scripts` plus an explicit allowlist (`pnpm.onlyBuiltDependencies`).
- `bun audit` runs in CI; a high or critical advisory fails the build unless the project's advisory log names it with the reason and a review date (`practices/dependency-management.md`, which also sets the fix deadlines).
- Exact versions for direct dependencies of auth, crypto, payment and parsing code; ranges elsewhere are frozen by the lockfile anyway.
- Never `curl | sh`, `npx some-cli@latest` or a floating `latest` tag in CI or Dockerfiles.
- Libraries do not replace edge validation: input from users is still bounded and schema-checked before it reaches a parser package (YAML, XML, markdown, images).

### Standard — adds

- A new direct dependency passes the checks in `practices/dependency-management.md` (platform first, maintained, downloads, licence); the supply-chain part checked here is its exact name, age, maintainer count and install scripts.
- Updates arrive through Renovate or Dependabot, grouped weekly, with a minimum release age of 3 days (`bunfig.toml` `[install] minimumReleaseAge` in seconds on Bun versions that support it; Renovate `minimumReleaseAge` otherwise). Security fixes skip the cooldown after a human looks.
- Private scopes are pinned to the private registry (`bunfig.toml` `[install.scopes]`), so `@company/utils` is never resolved from the public registry (dependency confusion).
- Docker base images pinned by digest (`oven/bun:1.2.x@sha256:…`), updated by the same bot; GitHub Actions pinned to a commit SHA (`devops/ci-cd.md`).
- `overrides` pins a patched version of a vulnerable transitive dependency until the parent releases a fix; each override has an issue link.

### Advanced — adds

- An SBOM (CycloneDX) is generated per release and stored with the artifact; a new advisory is matched against deployed SBOMs, not only `main`.
- Packages are installed through an internal mirror (Verdaccio, Artifactory) that enforces the cooldown and blocks known-bad versions.
- npm provenance (`npm audit signatures` or the registry's attestations) is checked for critical packages.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker publishes a compromised patch release of a popular dependency with a `postinstall` that steals tokens | Cooldown keeps it out for 3 days; even if installed, its script does not run because it is not in `trustedDependencies` |
| PR adds `expresss` or `lodahs` (typosquat) | Caught by the new-dependency review (age, downloads, name); rejected |
| Lockfile diff where a package resolves to a tarball URL on an unknown host | A CI step that lists resolved hosts in `bun.lock` (a `grep`; `lockfile-lint` reads only npm and yarn lockfiles) fails: resolved sources must be the configured registries |
| Critical advisory in a transitive dependency with no fixed parent release | `overrides` to the patched version, tests run; if none exists, an advisory-log entry with a review date and a mitigation note |
| Advisory only in a devDependency used by the test runner | Fails the audit like any other; when the code never ships to production, an advisory-log entry with the reason and a review date unblocks it, and it is fixed in the next weekly update |
| `@company/utils` exists privately and someone publishes `@company/utils` publicly | The scope is bound to the private registry; the public one is never fetched |
| Data at 100×: monorepo with 1,500 transitive packages and 40 update PRs a week | Grouped weekly PRs per ecosystem; audit uses the CI cache and finishes in under a minute |
| Twice / parallel: two update PRs both rewrite the lockfile | The second is rebased; CI runs `--frozen-lockfile` on the merged result (merge queue), never on a stale lockfile |
| Old state: dependencies added before this rule with install scripts already trusted | One pass lists `trustedDependencies` and every package with an install script (`bun pm untrusted`), each kept or removed with a reason |
| A package's new version adds network calls at import time (telemetry) | Noticed in the update review or by egress rules; pinned to the previous version or replaced |

## Example — Standard, Bun

```json
{
  "dependencies": {
    "hono": "4.7.10",
    "drizzle-orm": "0.44.2",
    "jose": "6.0.11",
    "zod": "4.0.5"
  },
  "trustedDependencies": ["sharp"],
  "overrides": {
    "cookie": "0.7.2"
  }
}
```

```toml
[install]
minimumReleaseAge = 259200

[install.scopes]
company = { url = "https://npm.company.internal/", token = "$NPM_TOKEN" }
```

```yaml
      - run: bun install --frozen-lockfile
      - run: bun audit --audit-level=high
      - run: bun pm untrusted
```

Versions above are illustrative; keep the project's. `bun pm untrusted` lists packages whose scripts were blocked, so a reviewer sees any new one. The registry token comes from CI secrets, never committed (`security/secrets.md`). Check that the installed Bun version supports each `bunfig.toml` key (`minimumReleaseAge` is recent) and each `bun audit` flag (`bun audit --help`) before relying on it; on an older Bun, keep the cooldown in Renovate only.

Other stacks: npm `npm ci --ignore-scripts` plus `npm audit --audit-level=high`; pnpm `pnpm install --frozen-lockfile` with `onlyBuiltDependencies` and `minimumReleaseAge`; Python `pip install --require-hashes -r requirements.txt` and `pip-audit`.

## Verify

- [ ] `[M]` Deleting `bun.lock` makes CI fail rather than resolve fresh versions.
- [ ] `[M]` A test package with a `postinstall` that writes a file does not write it after `bun install`.
- [ ] `[M]` Introducing a known-vulnerable version of a production dependency fails `bun audit` in CI.
- [ ] `[S]` A version published today is not installed by the update bot until the cooldown passes.
- [ ] `[S]` `docker inspect` of the production image shows a base pinned by digest.
- [ ] `[A]` The release artifact has an SBOM, and a query for a given package lists every deployed release containing it.

## Pitfalls

- **`bun install` without `--frozen-lockfile` in CI** → CI tests versions nobody reviewed → frozen.
- **Adding every package Bun warns about to `trustedDependencies`** → install scripts run again → read each script first.
- **Auto-merging every update the minute it is published** → compromised releases land in hours → cooldown and grouping.
- **`FROM oven/bun:latest`** → the build changes under you → pinned digest.

## Related

`devops/ci-cd.md` · `security/secrets.md` · `devops/vps-setup.md` · `quality/maintainability/tech-debt.md`
