# Releasing, versioning, rolling back

- **Situation:** "when do we release", version numbers, a changelog for the client, "the new version broke checkout, go back", a hotfix while a release is half-way, rolling back a release that ran a migration, release before a holiday or sale, mobile apps on an old version.
- **Skip when:** the mechanics of switching releases on the server (`devops/deploy-zero-downtime.md`) or API version contracts (`backend/api/versioning.md`); this file is the process and the decisions around them.
- **Decision:** every production release is one immutable artifact built once from a tagged commit on `main`, run on staging first, deployed by the blue/green script and recorded with a short changelog; when a release misbehaves, switch back to the previous artifact within 5 minutes if only code changed, and fix forward when data was already written in a new shape, never by a down-migration. Tag format, freeze dates and the changelog shape are defaults when the project has none; the owner's and the client's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One app, few users: tag per release, previous release kept, rollback command written down |
| Standard | Paying client: staging first, changelog for the client, release checklist, freeze windows, rollback rehearsed, artifact checksum |
| Advanced | SLA, mobile clients or partners: canary with automatic rollback on error rate, deploy and release decoupled by flags, signed tags |

## Rules

### Minimum — always, never cut

- Version apps by date: `vYYYY.MM.DD.N` (N counts releases that day); libraries and public APIs use semver (`backend/api/versioning.md`).
- The tag is created on the commit CI built; production deploys that artifact, never a rebuild and never a branch head. On the server the release directory is named by the tagged commit's 40-character SHA, the only name `deploy-entry` accepts (`devops/ci-cd.md`); the tag maps to it with `git rev-list -n 1 <tag>`.
- The previous release stays on the server, ready to start (`devops/deploy-zero-downtime.md`), and the rollback command is in the runbook.
- Schema changes ship expand-first, so the previous release runs on the new schema; a release whose rollback would need a down-migration is not shipped as is.
- After deploy, watch errors and the key business number (orders, sign-ins) for 15 minutes before calling it done.

### Standard — adds

- Every release runs on staging first with the same artifact (`devops/staging-environment.md`); its checksum (`sha256sum release.tgz`) is recorded and verified by the production deploy job before unpacking.
- Release checklist: migrations reviewed, flags set, changelog written, client told if behaviour changes, rollback target named.
- Changelog for the client in the client's language, grouped by what they will notice (new, changed, fixed), no internal jargon; the git log is not a changelog.
- No releases Thursday after 15:00 or on Friday and Saturday (Egypt's weekend), the day before public holidays, during the client's sale days (White Friday, Ramadan evenings for food and retail) or the last two days of the month for payroll and accounting, except hotfixes. Times are Africa/Cairo for that date.
- Rollback decision in under 5 minutes: code-only problem → switch back; problem in data already written → fix forward; security leak → switch back first, decide the rest after.
- Ship big features dark behind a flag (`domains/saas/feature-flags.md`), so "release" is turning it on and "rollback" is turning it off.

### Advanced — adds

- Canary: 5% of traffic for 10 minutes; error rate above 1% or p95 above the budget rolls back automatically.
- Signed tags and a protected tag pattern so only the release job creates `v*` tags.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Hotfix needed while a release is on staging with unreleased commits on `main` | Branch from the production tag, fix, tag `v2026.12.03.2`, run on staging alone, deploy, cherry-pick to `main` the same day; the half-tested release is not dragged in |
| Release added a column and backfilled it; a bug appears in the new code | Roll back the code only; the column stays (the old release ignores it); fix forward in the next release; no down-migration |
| Release N+2 dropped a column and it turns out to be needed | Not a rollback: restore the column's data from the last backup into a side database and copy it back by `Id` and `TenantId`; the contract step waits a full release cycle after N+1 for exactly this reason |
| New release wrote rows in a format the old release cannot read | Rollback would break those rows; fix forward, and the next expand step makes the old reader tolerant before the writer changes |
| Jobs enqueued by the new release with a new payload field | The previous release's worker ignores unknown fields and processes them, or the job name is versioned (`SendInvoiceV2`) so the old worker never picks them up |
| Release exposes another tenant's data (`GET /reports/:id` without the tenant filter) | Roll back at once, no fix-forward debate; then incident process (`practices/incident-postmortem.md`): which tenants, which records, client and legal notification |
| Attacker or a mistaken teammate pushes a tag `v2026.12.03.9` from a laptop | Protected tag pattern rejects it; the deploy only accepts artifacts built by CI whose checksum matches the record |
| Data at 100×: release goes to 100× the users and p95 doubles | Canary or the 15-minute watch catches it; rollback by switching the slot; the slow query gets an index in a forward fix |
| Twice / parallel: two releases approved within minutes | Deploy concurrency group queues them; the second deploys after the first finishes, and each records its own rollback target |
| Mobile app already released calls an endpoint changed in this release | API stays backward compatible for supported app versions (`mobile/force-update.md`); rollback of the server never removes an endpoint a live app version uses |

## Example — Standard, tag and verify

```bash
set -euo pipefail
git fetch --tags --force origin
Date=$(TZ=Africa/Cairo date +%Y.%m.%d)
Last=$(git tag --list "v$Date.*" | sed "s/^v$Date\.//" | sort -n | tail -1)
Tag="v$Date.$(( ${Last:-0} + 1 ))"
git tag -a "$Tag" -m "Release $Tag" "$GITHUB_SHA"
git push origin "$Tag"
sha256sum release.tgz | tee "release-$Tag.sha256"
```

```bash
set -euo pipefail
Tag="$1"
Host="$2"
[[ "$Tag" =~ ^v[0-9]{4}\.[0-9]{2}\.[0-9]{2}\.[0-9]+$ ]] || { echo "bad tag"; exit 1; }
Sha=$(git rev-list -n 1 "refs/tags/$Tag")
sha256sum -c "release-$Tag.sha256"
mkdir -p stage
tar -xzf release.tgz -C stage
rsync -az --delete stage/ "deploy@$Host:$Sha/"
ssh "deploy@$Host" "deploy $Sha"
```

The first script fetches tags because CI clones shallow without them; two release jobs racing for the same number fail on `git push` of an existing tag instead of overwriting it. The second script is the production deploy job; the tag is checked against the release pattern before it reaches `git`: it downloads the artifact and checksum file staging used, refuses a mismatch, and goes through the `deploy-entry` forced command (`devops/ci-cd.md`). Rollback is `ssh deploy@$Host "deploy <previous release SHA>"`, the same switch back to the release kept on the server (`devops/deploy-zero-downtime.md`). The release job runs in CI with `contents: write` only for tagging. Other stacks: semver tags with `changesets` for libraries; mobile store releases follow the store's staged rollout percentages.

## Verify

- [ ] `[M]` The live release directory name equals `git rev-list -n 1` of a release tag on `main`.
- [ ] `[M]` Rollback to the previous release on staging completes in under 5 minutes and the app works on the current schema.
- [ ] `[S]` A tampered `release.tgz` fails `sha256sum -c` and is not unpacked.
- [ ] `[S]` The last 5 releases each have a client-facing changelog entry.
- [ ] `[S]` No production deploy in the last quarter fell inside a freeze window, except labelled hotfixes.
- [ ] `[A]` A canary with an injected 5% error rate rolls back by itself.

## Pitfalls

- **Rebuilding for production** → not what staging tested → promote the same artifact.
- **Down-migrations as rollback** → data written since the release is lost → expand/contract and fix forward.
- **Hotfix from a `main` full of unreleased work** → untested changes ship in an emergency → branch from the tag.
- **Releasing Thursday evening** → nobody around when it breaks on the weekend → freeze windows.

## Related

`devops/deploy-zero-downtime.md` · `devops/ci-cd.md` · `practices/git-workflow.md` · `backend/data/migrations.md` · `backend/api/versioning.md` · `domains/saas/feature-flags.md`
