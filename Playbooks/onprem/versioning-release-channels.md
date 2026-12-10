# Product versioning and release channels

- **Situation:** "what version is the client on", "can we skip to 4.0", "how long do we support 3.x", a changelog for an installed product, "what counts as a breaking change", "which version does the client with an expired contract get", a bug report with no version number.
- **Skip when:** a hosted product with one live version (`practices/release-rollback.md` date versions); the update mechanics (`onprem/update-delivery-signing.md`, `onprem/upgrade-migrations-rollback.md`).
- **Decision:** the product uses semver `MAJOR.MINOR.PATCH` where MAJOR = breaking change or data-model change that needs a migration plan, MINOR = features and backward-compatible changes, PATCH = fixes only; two channels, `current` (latest minor) and `lts` (one line started every 12 months, supported 24 months); support follows the maintenance contract, never the calendar alone. Windows and cadence are defaults when the project has none; one version string everywhere and a changelog with `Upgrade notes` are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One or two installed clients: semver, tag per release, changelog, version visible in the product |
| Standard | Several clients on different versions: channels, LTS line, support window per contract, deprecation policy, Breaking section |
| Advanced | Many clients or regulated sectors: security-only phase, extended-support contract, release calendar published to clients |

## Rules

### Minimum — always, never cut

- One source of truth: `version` in `package.json`; the build writes it into `manifest.json` and the binary (`bun build --define`). The UI footer, `GET /api/v1/system/version`, `<product>ctl version` and the support bundle print the same string plus build SHA.
- PATCH never contains a migration that changes columns, a config key change or a new feature; if it does, it is a MINOR.
- MAJOR is mandatory when any of these happens: a destructive or non-reversible data migration, a removed API endpoint or field, a removed module, a config key removed, a minimum OS, Postgres or Bun change that needs client action.
- A pre-release is `4.2.0-rc.1`; it never reaches a client's production, only staging or a pilot client who agreed in writing.
- The tag `v4.2.1` is created on the commit that built the signed bundle (`onprem/release-bundle-installer.md`); a version number is never reused or re-published with different content.
- Every release has an entry in `CHANGELOG.md` with sections `Added`, `Changed`, `Fixed`, `Security`, `Upgrade notes`; `Upgrade notes` is required even when it says "none".

### Standard — adds

- Channels: `current` is the latest MINOR of the latest MAJOR; `lts` is one MINOR picked each January and then receives PATCH releases only (security and data-loss fixes, no features) for 24 months; a new LTS line starts every 12 months, so two LTS lines overlap for 12 months.
- Support window by contract (`practices/maintenance-contracts-sla.md`): an active maintenance contract gets fixes for the version it runs if that version is `lts` or one of the last two MINORs of `current`; contract lapsed = no fixes and no support for incidents, but the installed version keeps working (`onprem/license-enforcement.md`).
- A client on `lts` upgrades to the next LTS directly; a client on `current` follows MINORs. Skipping versions is bounded by `minCoreUpgradeFrom` in the manifest (`onprem/upgrade-migrations-rollback.md`).
- The changelog has a `Breaking` section on MAJORs and any MINOR that touches a module contract (`onprem/module-compatibility.md`), each item with: what changed, who is affected, what the admin does, and the `<product>ctl` command when one exists.
- Deprecation: announce in the `Deprecated` section of release N, keep working with a warning (logged once per day, shown in the admin console) through release N+2 MINORs and at least 6 months, remove only in the next MAJOR; the removal is repeated in `Upgrade notes` of that MAJOR.
- Public API versioned by path (`/api/v1`) and moves only on a MAJOR (`backend/api/versioning.md`); a v1 route removed earlier than 12 months after v2 ships is a breaking change of its own.
- The changelog is written in the client's language for the client-visible parts (`practices/release-rollback.md`); `Upgrade notes` stay in English next to the command lines.

### Advanced — adds

- A published release calendar: MINOR every 3 months, PATCH as needed, LTS declared in January; EOL dates are listed per line on the portal.
- Extended support (a 3rd year of an LTS) is a paid contract line, quoted per client (`onprem/pricing-contracts-sla.md`); it keeps one backport branch alive for that client.
- A `Security` phase for the last 6 months of an LTS: only CVE fixes, announced in the changelog.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client reports "a bug" without a version | `<product>ctl version` output and the footer are the first question; the support bundle always carries it |
| A fix needs a column added | It is a MINOR (or a PATCH with no schema change plus a feature flag), never a PATCH with a migration |
| Hotfix for 3.4.x while 3.6 is current | Backported to the `release/3.4` branch, tagged `v3.4.7`, listed in the changelog under that line |
| Contract lapsed, client asks for a fix | Fix lands on `current`/`lts`; the lapsed client gets it only after renewal, with no special build |
| Client on `2.9` (EOL) asks to jump to `4.1` | Refused by `minCoreUpgradeFrom`; step through the LTS (`3.x`) first |
| Data at 100× (200 installations, 6 live lines) | The cap is two LTS lines plus the last two current MINORs, so at most 4 lines receive backports; older lines are EOL by policy, not by negotiation |
| Twice / parallel: two engineers tag `v4.2.1` on different commits | The tag exists once; CI refuses to build a version already present in the release registry |

## Example — Standard, Bun + Hono

```ts
const VersionPattern = /^(\d+)\.(\d+)\.(\d+)(?:-(rc\.\d+))?$/

export function ParseVersion(Value: string) {
  const M = VersionPattern.exec(Value)
  if (!M) throw new AppError("VERSION_INVALID", 400)
  return { Major: Number(M[1]), Minor: Number(M[2]), Patch: Number(M[3]), Pre: M[4] ?? null }
}

export function CompareVersions(A: string, B: string) {
  const X = ParseVersion(A), Y = ParseVersion(B)
  return X.Major - Y.Major || X.Minor - Y.Minor || X.Patch - Y.Patch || (X.Pre ? 0 : 1) - (Y.Pre ? 0 : 1)
}

export const BuildInfo = { Version: process.env.PRODUCT_VERSION!, Sha: process.env.PRODUCT_SHA!, Channel: process.env.PRODUCT_CHANNEL! }

export const SystemRoutes = new Hono().get("/version", (C) => C.json(BuildInfo))
```

`PRODUCT_VERSION` is injected at compile time by the bundle build, so the binary cannot report a version other than the manifest's. A table `ReleaseRegistry (Version, Channel, Sha, PublishedAt, EolAt, Notes)` on the vendor side backs the calendar.

## Verify

- [ ] `[M]` The footer, `/api/v1/system/version`, `<product>ctl version` and `manifest.json` show the same version.
- [ ] `[M]` Every changelog entry has an `Upgrade notes` section; CI fails when it is missing.
- [ ] `[M]` Re-running the release job for an existing tag fails.
- [ ] `[S]` A PATCH diff that adds a file under any `migrations/` folder fails CI.
- [ ] `[S]` A removed config key or endpoint without a prior `Deprecated` entry fails the release checklist.
- [ ] `[A]` The portal lists each line with its EOL date, matching `ReleaseRegistry`.

## Pitfalls

- **Semver MINOR that hides a data migration** → client skips it as "safe" and cannot roll back → destructive or contract-phase migrations only on MAJOR.
- **A different version string in the UI and the bundle** → support debugs the wrong release → one `BuildInfo` injected at build.
- **Promising "support forever"** → six lines to backport by hand → the window is in the contract and the EOL date is public.
- **Changelog copied from git log** → client cannot tell what they must do → `Upgrade notes` written by hand.
- **Re-publishing a tag with a fix** → two bundles with one version and different hashes → new PATCH, always.

## Related

`onprem/update-delivery-signing.md` · `onprem/upgrade-migrations-rollback.md` · `onprem/fleet-version-tracking.md` · `onprem/release-bundle-installer.md` · `onprem/module-compatibility.md` · `onprem/pricing-contracts-sla.md` · `practices/release-rollback.md` · `practices/maintenance-contracts-sla.md` · `practices/hotfix-process.md` · `backend/api/versioning.md`
