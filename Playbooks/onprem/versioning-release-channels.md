# Product versioning and release channels

- **Situation:** "what version is the client on", "can we skip to 4.0", "how long do we support 3.x", a changelog for an installed product, "what counts as a breaking change", "which version does the client with an expired contract get", a bug report with no version number.
- **Skip when:** a hosted product with one live version (`practices/release-rollback.md` date versions); the update mechanics (`onprem/update-delivery-signing.md`, `onprem/upgrade-migrations-rollback.md`).
- **Decision:** the product uses semver `MAJOR.MINOR.PATCH` where MAJOR = breaking change or data-model change that needs a migration plan, MINOR = features and backward-compatible changes, PATCH = fixes only; one channel, `current` (latest minor), and patches go to the last two minor lines only, with no LTS; support follows the maintenance contract (`onprem/INDEX.md` "Shared conventions"), never the calendar alone. Windows and cadence are defaults when the project has none; one version string everywhere and a changelog with `Upgrade notes` are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One or two installed clients: semver, tag per release, changelog, version visible in the product |
| Standard | Several clients on different versions: last-two-minors support window per contract, deprecation policy, Breaking section |
| Advanced | Many clients or regulated sectors: security-only phase for the older line, release calendar published to clients |

## Rules

### Minimum — always, never cut

- One source of truth: `version` in `package.json`; the build writes it into `manifest.json` and the binary (`bun build --define`). The UI footer, `GET /api/v1/system/version`, `<product>ctl version` and the support bundle print the same string plus build SHA.
- PATCH never contains a migration that changes columns, a config key change or a new feature; if it does, it is a MINOR.
- MAJOR is mandatory when any of these happens: a destructive or non-reversible data migration, a removed API endpoint or field, a removed module, a config key removed, a minimum OS, Postgres or Bun change that needs client action.
- A pre-release is `4.2.0-rc.1`; it never reaches a client's production, only staging or a pilot client who agreed in writing. A client-specific build uses build metadata (`4.2.1+acme.1`) on top of a released version.
- The tag `v4.2.1` is created on the commit that built the signed bundle (`onprem/release-bundle-installer.md`); a version number is never reused or re-published with different content, and a client fix that differs gets a new build metadata (`+acme.2`) or a new PATCH.
- Every release has an entry in `CHANGELOG.md` with sections `Added`, `Changed`, `Fixed`, `Security`, `Upgrade notes`; `Upgrade notes` is required even when it says "none".

### Standard — adds

- Supported lines: the last two MINOR lines. `current` is the latest MINOR; the one before it receives PATCH releases only (security and data-loss fixes, no features); when a new MINOR ships, the oldest supported line leaves support. There is no LTS and no extended-support line.
- Support window by contract (`practices/maintenance-contracts-sla.md`): an active maintenance contract gets fixes for the version it runs if that version is one of the last two MINORs; a lapsed contract gets no updates and no fixes, only one notice per critical CVE, and the installed version keeps working (`onprem/license-enforcement.md`); renewal after a lapse carries a reinstatement fee.
- A client follows MINORs and may skip some; skipping versions is bounded by `minCoreUpgradeFrom` in the manifest (`onprem/upgrade-migrations-rollback.md`).
- The changelog has a `Breaking` section on MAJORs and any MINOR that touches a module contract (`onprem/module-compatibility.md`), each item with: what changed, who is affected, what the admin does, and the `<product>ctl` command when one exists.
- Deprecation: announce in the `Deprecated` section of release N, keep working with a warning (logged once per day, shown in the admin console) through release N+2 MINORs and at least 6 months, remove only in the next MAJOR; the removal is repeated in `Upgrade notes` of that MAJOR.
- Public API versioned by path (`/api/v1`) and moves only on a MAJOR (`backend/api/versioning.md`); a v1 route removed earlier than 12 months after v2 ships is a breaking change of its own.
- The changelog is written in the client's language for the client-visible parts (`practices/release-rollback.md`); `Upgrade notes` stay in English next to the command lines.

### Advanced — adds

- A published release calendar: MINOR every 3 months, PATCH as needed; the EOL date of each line (its successor's release plus one MINOR) is listed on the portal.
- A `Security` phase for the older supported line: only CVE fixes, announced in the changelog.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client reports "a bug" without a version | `<product>ctl version` output and the footer are the first question; the support bundle always carries it |
| A fix needs a column added | It is a MINOR (or a PATCH with no schema change plus a feature flag), never a PATCH with a migration |
| Hotfix needed for 3.5.x while 3.6 is current | Backported to `release/3.5`, tagged `v3.5.4`; a client on 3.4 gets "upgrade", no backport |
| Contract lapsed, client asks for a fix | Fix lands on the supported lines; the lapsed client gets no update until renewal (plus the reinstatement fee), with no special build; a critical CVE gets one notice |
| Client on `2.9` (EOL) asks to jump to `4.1` | Refused by `minCoreUpgradeFrom`; step through the named intermediate version (`3.x`) first |
| Data at 100× (200 installations, 6 live lines) | The cap is the last two MINOR lines, so at most 2 lines receive backports; older lines are EOL by policy, not by negotiation |
| Twice / parallel: two engineers tag `v4.2.1` on different commits | The tag exists once; CI refuses to build a version already present in `Releases` |

## Example — Standard, Bun + Hono

```ts
const VersionPattern = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/

export function ParseVersion(Value: string) {
  const M = VersionPattern.exec(Value)
  if (!M) throw new AppError("VERSION_INVALID", 400)
  return { Major: Number(M[1]), Minor: Number(M[2]), Patch: Number(M[3]), Pre: M[4] ? M[4].split(".") : [], Build: M[5] ?? null }
}

function ComparePre(A: string[], B: string[]) {
  if (!A.length || !B.length) return A.length === B.length ? 0 : A.length ? -1 : 1
  for (let I = 0; I < Math.min(A.length, B.length); I++) {
    if (A[I] === B[I]) continue
    const AN = /^\d+$/.test(A[I]), BN = /^\d+$/.test(B[I])
    if (AN && BN) return Number(A[I]) - Number(B[I])
    if (AN !== BN) return AN ? -1 : 1
    return A[I] < B[I] ? -1 : 1
  }
  return A.length - B.length
}

export function CompareVersions(A: string, B: string) {
  const X = ParseVersion(A), Y = ParseVersion(B)
  return X.Major - Y.Major || X.Minor - Y.Minor || X.Patch - Y.Patch || ComparePre(X.Pre, Y.Pre)
}

export const BuildInfo = { Version: process.env.PRODUCT_VERSION!, Sha: process.env.PRODUCT_SHA!, Channel: process.env.PRODUCT_CHANNEL! }

export const SystemRoutes = new Hono().get("/version", (C) => C.json(BuildInfo))
```

`PRODUCT_VERSION` is injected at compile time by the bundle build, so the binary cannot report a version other than the manifest's. `CompareVersions` follows semver precedence: `4.2.0-rc.2` < `4.2.0-rc.10` < `4.2.0`, and build metadata (`+acme.1`) is ignored in ordering. The vendor-side `Releases (Version, Channel, Sha, PublishedAt, EolAt, Notes)` table backs the calendar.

## Verify

- [ ] `[M]` The footer, `/api/v1/system/version`, `<product>ctl version` and `manifest.json` show the same version.
- [ ] `[M]` Every changelog entry has an `Upgrade notes` section; CI fails when it is missing.
- [ ] `[M]` Re-running the release job for an existing tag fails.
- [ ] `[S]` `CompareVersions("4.2.0-rc.2", "4.2.0-rc.10")` is negative, `4.2.0-rc.1` < `4.2.0`, and `4.2.1+acme.1` equals `4.2.1` in ordering.
- [ ] `[S]` A PATCH diff that adds a file under any `migrations/` folder fails CI.
- [ ] `[S]` A removed config key or endpoint without a prior `Deprecated` entry fails the release checklist.
- [ ] `[A]` The portal lists each line with its EOL date, matching `Releases`.

## Pitfalls

- **Semver MINOR that hides a data migration** → client skips it as "safe" and cannot roll back → destructive or contract-phase migrations only on MAJOR.
- **A different version string in the UI and the bundle** → support debugs the wrong release → one `BuildInfo` injected at build.
- **Promising "support forever"** → six lines to backport by hand → the window is in the contract and the EOL date is public.
- **Changelog copied from git log** → client cannot tell what they must do → `Upgrade notes` written by hand.
- **Re-publishing a tag with a fix** → two bundles with one version and different hashes → new PATCH, always.

## Related

`onprem/update-delivery-signing.md` · `onprem/upgrade-migrations-rollback.md` · `onprem/fleet-version-tracking.md` · `onprem/release-bundle-installer.md` · `onprem/module-compatibility.md` · `onprem/pricing-contracts-sla.md` · `practices/release-rollback.md` · `practices/maintenance-contracts-sla.md` · `practices/hotfix-process.md` · `backend/api/versioning.md`
