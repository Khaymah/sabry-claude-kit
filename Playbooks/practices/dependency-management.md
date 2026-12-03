# Dependencies: adding, updating, removing

- **Situation:** "should we add this package", a CVE alert from Dependabot or `bun audit`, a fix only in a breaking major, 40 update PRs nobody merges, a compromised or typo-squatted package, a dependency whose licence changed, "remove what we don't use".
- **Skip when:** nothing; even a script with one dependency has a lockfile. The supply-chain controls (frozen install, install scripts, typo-squats, release-age cooldown, pinned images and actions) are owned by `security/dependency-supply-chain.md`; this file is the working process: when to add, how updates and advisories flow, majors, licences, removal.
- **Decision:** add a dependency only when the platform (Bun, Web APIs, Postgres) or an installed package cannot do it in a few lines; lock exact versions with the committed `bun.lock` and `--frozen-lockfile` in CI; take updates weekly as grouped minor/patch PRs that merge on a green gate after a 3-day release-age delay, majors one at a time with the changelog read, and fix security advisories on a severity clock. Thresholds below are defaults when the project has none; the owner's policy wins.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any project: justification for each new package, lockfile, frozen install, `bun audit` in CI for high and critical |
| Standard | Production: Renovate or Dependabot grouped weekly, release-age delay, severity clock, licence check, unused-dependency check |
| Advanced | Regulated client or many services: SBOM per release, dependency review action, private registry mirror, allowlist of approved packages |

## Rules

### Minimum — always, never cut

- Before adding: can Bun, the standard library, Postgres or an installed package do it? (`Bun.password`, `Bun.sql`, `fetch`, `crypto.randomUUID`, `Intl`). No new dependency for a few lines.
- A new package is checked for: maintained (release in the last 12 months), downloads, open security advisories, licence, install scripts, and the exact name (typo-squats such as `expresss`, `drizle-orm`).
- Lockfile, frozen install and `trustedDependencies` follow `security/dependency-supply-chain.md`; this file never relaxes them.
- `bun audit --audit-level=high` runs in CI; a high or critical advisory fails the build unless an entry in the project's advisory log explains why it is not reachable, with a review date.
- Never `bun update` everything in one commit on a production project; updates come as reviewable PRs.

### Standard — adds

- Renovate (or Dependabot) weekly, outside Thursday and Friday Cairo time: one PR for all non-major dev dependencies, one for non-major runtime dependencies, one PR per major. `minimumReleaseAge: "3 days"` so freshly hijacked versions are usually pulled before they reach you.
- Patch and minor PRs merge when the gate is green; majors need the changelog's breaking section read and a note in the PR of what changed for us.
- Severity clock from the advisory's publication: critical and reachable within 48 hours, high within 7 days, moderate in the next weekly batch, low with the next routine update.
- Transitive vulnerability with a patched version in the same major: pin it with `overrides` in `package.json`, and remove the override when the parent updates.
- Licences: MIT, Apache-2.0, BSD and ISC are fine; GPL, AGPL, SSPL or "source available" in a client's closed product goes to the owner before merging. The CI gate is the SPDX-expression check of `practices/open-source-licences.md`, not `license-checker --onlyAllow`, which matches substrings and passes `(MIT AND GPL-3.0)`.
- Every quarter, `knip` (or `depcheck`) lists unused dependencies; remove them with their imports in one PR.
- GitHub Actions pinned to commit SHAs and updated by the same bot (`devops/ci-cd.md`).

### Advanced — adds

- SBOM (CycloneDX) attached to each release; dependency review action blocks PRs adding packages with known advisories or banned licences.
- A registry mirror or proxy so a deleted or hijacked upstream version cannot change a build.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Critical CVE in a direct dependency; the fix exists only in the next major | If the vulnerable path is reachable, upgrade the major in a dedicated PR within 48 hours; if that cannot be done safely in time, mitigate first (disable the feature, validate the input that reaches it, WAF rule), log it, and finish the major within 7 days |
| Same CVE, but our code never calls the vulnerable function | Recorded in the advisory log with the reason and a review date; the upgrade joins the normal major queue, not an emergency |
| CVE in a transitive dependency with a patched minor | `overrides` pins the patched version, tests pass, ships this week; override removed when the parent catches up |
| A popular package publishes a malicious version | `minimumReleaseAge` and the frozen lockfile keep it out; if it was installed, treat the CI and dev machines as compromised and rotate the secrets they held |
| Attacker publishes `drizle-orm` and a PR adds it | Review catches the misspelt name in the `package.json` diff; the PR is closed and the author's machine checked |
| A package changes its licence to a non-open one in a new major | Stay on the last open version, record it, and plan a replacement; never upgrade past it without the owner |
| Data at 100×: 1,500 transitive packages, install takes 4 minutes in CI | Cache keyed on the `bun.lock` hash brings installs under 30 s; the count itself is a signal to remove heavy dependencies |
| Twice / parallel: two update PRs both change `bun.lock` | Merge one; the bot rebases the other; lockfile conflicts are resolved by re-running `bun install`, never by hand-editing |
| Renovate opened 40 PRs and nobody merges them | Grouping and a weekly schedule cut them to 3–5; automerge for dev-dependency minor and patch updates with a green gate |
| A major upgrade of the ORM changes query behaviour | Upgraded alone, with the integration tests on a real Postgres and a staging soak before production (`devops/staging-environment.md`) |

## Example — Standard, Renovate and CI

```json
{
  "$schema": "https://docs.renovatebot.com/renovate-schema.json",
  "extends": ["config:recommended", "helpers:pinGitHubActionDigests"],
  "timezone": "Africa/Cairo",
  "schedule": ["before 10am on monday"],
  "minimumReleaseAge": "3 days",
  "prConcurrentLimit": 5,
  "vulnerabilityAlerts": { "minimumReleaseAge": null, "labels": ["security"] },
  "packageRules": [
    { "matchDepTypes": ["devDependencies"], "matchUpdateTypes": ["minor", "patch"], "groupName": "dev dependencies", "automerge": true },
    { "matchDepTypes": ["dependencies"], "matchUpdateTypes": ["minor", "patch"], "groupName": "runtime dependencies" },
    { "matchUpdateTypes": ["major"], "dependencyDashboardApproval": true }
  ]
}
```

```yaml
      - uses: oven-sh/setup-bun@<pinned-sha>
        with:
          bun-version-file: .bun-version
      - run: bun install --frozen-lockfile
      - run: bun audit --audit-level=high
      - run: bunx knip --dependencies
```

Security PRs skip the release-age delay. Check that your Bun version supports each `bun audit` flag (`bun audit --help`). `knip` is a pinned dev dependency, so `bunx` runs the locked version instead of downloading the latest. Other stacks: npm/pnpm use `npm ci` / `pnpm install --frozen-lockfile` and `npm audit --audit-level=high`; Python pins with `uv lock`; PHP with `composer.lock` and `composer audit`.

## Verify

- [ ] `[M]` CI fails when `bun.lock` does not match `package.json`.
- [ ] `[M]` `bun audit --audit-level=high` passes or every finding is in the advisory log with a review date in the future.
- [ ] `[M]` `trustedDependencies` lists only packages whose install scripts were read.
- [ ] `[S]` No open security PR is older than its severity clock.
- [ ] `[S]` `knip --dependencies` reports no unused packages.
- [ ] `[A]` The last release has an SBOM attached.

## Pitfalls

- **Adding a package for a few lines** → supply-chain risk and upgrade work forever → platform first.
- **`bun install` without frozen lockfile in CI** → production runs untested versions → `--frozen-lockfile`.
- **Ignoring update PRs for months** → the CVE fix lands behind three majors → weekly small updates.
- **Hand-merging lockfile conflicts** → inconsistent tree → regenerate.

## Related

`security/dependency-supply-chain.md` · `devops/ci-cd.md` · `practices/code-review.md` · `practices/release-rollback.md` · `security/secrets.md` · `quality/maintainability/tech-debt.md`
