# Hotfix process

- **Situation:** "fix it now in production", a bug found on Friday afternoon, the client calls every request "urgent", a fix during the release freeze, a hotfix that needs a migration, editing a file on the server over SSH, a mobile app bug that cannot wait for store review, two hotfixes on the same day, the hotfix that never reached `main`.
- **Skip when:** the bug is S3 or S4 (`practices/bug-triage-severity.md`): it waits for the next release. The branch and tag mechanics are in `practices/git-workflow.md` and `practices/release-rollback.md`; the incident handling around an outage is `practices/incident-postmortem.md`.
- **Decision:** a hotfix exists only for an S1 or S2 in production and only after rollback or a feature flag was ruled out as the faster fix; it contains the smallest change plus a test that fails without it, passes the full CI gate, ships through the normal pipeline as its own tagged release (allowed inside freeze windows), and is merged back to `main` the same day. Coverage hours and who may approve are defaults when the contract has none; the gate, the test and the no-SSH-edit rule stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any production system: S1/S2 only, gate never skipped, tag, back-merge same day |
| Standard | Paying client: client informed before and after, freeze exception logged, staging run of the hotfix artifact, back-merge check in CI |
| Advanced | SLA or mobile clients: hotfix drill, canary for the hotfix, server-side kill switch for every mobile feature |

## Rules

### Minimum — always, never cut

- Only S1 or S2 qualifies. "Urgent" from the client does not change the severity; impact does.
- First ask: does rolling back to the previous release (`practices/release-rollback.md`) or switching the feature off (`domains/saas/feature-flags.md`) stop the harm faster? If yes, do that first and hotfix calmly after.
- Branch per `practices/git-workflow.md`: from `main` when it holds nothing unreleased, otherwise from the production tag as `hotfix/<id>`.
- The change is the fix only: no refactor, no "while I'm here", no dependency updates except the one that is the fix.
- A test that fails before the fix and passes after is part of the hotfix. Under severe time pressure the test may follow within the same working day, recorded on the PR; the CI gate is never skipped.
- Never edit code, config or data on the server by hand. Data repairs go through a reviewed script (`backend/data/data-backfills.md`).
- Schema changes in a hotfix are additive only (new index, new nullable column); anything else waits for a normal release.
- Merged back to `main` the same day; the next normal release must contain the fix.

### Standard — adds

- The hotfix artifact runs on staging before production, even for 10 minutes; the smoke test runs after deploy (`quality/testability/smoke-tests-post-deploy.md`).
- Client informed when the hotfix starts (S1: within the incident's update cadence) and when it is live, in plain words.
- Hotfixes inside a freeze window (Thursday after 15:00, Friday–Saturday, holidays, sale days) are labelled `hotfix` in the deploy log; any other deploy in the window is refused.
- CI on `main` checks that every `hotfix/*` tag's commit is contained in `main` (`git merge-base --is-ancestor` or a cherry-pick reference) and fails the release otherwise.
- Billing: defects in signed scope during warranty are free; after warranty they follow the maintenance contract (`practices/maintenance-contracts-sla.md`).

### Advanced — adds

- Hotfix through the canary (5% for 10 minutes) when the error is not total.
- Every mobile feature that talks to money or data has a server-side switch, so a mobile hotfix starts as a server change.

## Edge cases

| Case | Expected behaviour |
|---|---|
| S2 report Thursday 16:30 Cairo, freeze window | Rollback or flag first; if neither works, hotfix through the pipeline, labelled `hotfix`, with you watching for 30 minutes after |
| Client labels a wrong colour on the receipt "urgent, fix today" | S4: next release; the reply gives the date. No hotfix |
| Data at 100×: production queries time out after the orders table grew 100× (missing index on `Orders("TenantId", "CreatedAt")`) | Hotfix is one `CREATE INDEX CONCURRENTLY IF NOT EXISTS` run as its own script outside any transaction (`drizzle-kit migrate` wraps pending files in one transaction, where `CONCURRENTLY` fails), with `lock_timeout` set (`backend/data/migrations.md`); a failed build leaves an `INVALID` index that `IF NOT EXISTS` skips, so `pg_index.indisvalid` is checked and an invalid one dropped and rebuilt; `EXPLAIN` on production-sized staging shows the index used |
| Release exposed another tenant's data | Roll back at once; then the hotfix adds the tenant condition to the query and a test that another tenant's id returns `404`; incident process runs in parallel |
| Developer fixes it by editing a file on the server over SSH | Forbidden; the next deploy would overwrite it and nobody can review it. The edit is reverted by redeploying the current release, then the fix goes through a PR |
| Twice / parallel: two hotfixes needed the same day | Serialized by the deploy concurrency group; the second branches from the first hotfix's tag, so it includes it |
| Hotfix tag deployed, but nobody merged it to `main`; next release reintroduces the bug | Prevented by the CI containment check; if found later, cherry-pick and add the missing test |
| Mobile app crashes on checkout for an app version already in the stores | Server-side switch turns off the failing path or the API answers that version compatibly; the app fix goes to store review with expedited review requested; force update only for an S1 (`mobile/force-update.md`) |
| Fix needs a destructive migration (drop or type change) | Not a hotfix: mitigate with code or a flag now, schedule expand → contract in normal releases |
| Hotfix itself fails the smoke test in production | Roll back to the release before the hotfix (`practices/release-rollback.md`); the hotfix returns to staging |

## Example — Standard, hotfix steps

```bash
set -euo pipefail
Id="$1"
[[ "$Id" =~ ^BUG-[0-9]{1,6}$ ]] || { echo "bad id"; exit 1; }
git fetch --tags origin
Prod=$(git describe --tags --abbrev=0 --match 'v*' origin/main)
git switch -c "hotfix/$Id" "$Prod"
```

```markdown
Hotfix BUG-52 (S1, money) — checklist
- [ ] Rollback or flag considered: not enough because the bug exists in the previous release too
- [ ] Branch from production tag v2026.03.01.1
- [ ] Fix + test "two parallel full-amount refunds → one 201, one 409" (fails before, passes after)
- [ ] CI gate green; artifact on staging; smoke test pass
- [ ] Tag v2026.03.02.1; deployed 13:05 Cairo; watched 30 min, error rate normal
- [ ] Client told at 12:10 (start) and 13:40 (live)
- [ ] Cherry-picked to main in PR #214, merged 15:20
- [ ] Data repair: 3 duplicate refunds reversed via reviewed script, run record DataFixRuns #18
```

`git describe` picks the newest release tag reachable from `main`; when production runs a hotfix tag that is not on `main` yet, use the tag recorded in the deploy log instead. Other hosts: the same steps with GitLab protected tags.

## Verify

- [ ] `[M]` Every `hotfix/*` PR in the last quarter links an S1 or S2 item.
- [ ] `[M]` Every hotfix tag's commit is contained in `main` (`git merge-base --is-ancestor <tag> main` or a recorded cherry-pick).
- [ ] `[M]` No deploy in the log came from a path other than the pipeline.
- [ ] `[S]` Each hotfix PR includes a test that fails on the parent commit.
- [ ] `[A]` The mobile app's money and data features each have a server-side switch.

## Pitfalls

- **Hotfixing what a rollback would stop** → slower recovery under pressure → rollback first.
- **"While I'm here" changes** → the hotfix breaks something else → the fix only.
- **SSH edits on production** → lost on next deploy, unreviewed → pipeline only.
- **Forgetting the back-merge** → the bug returns with the next release → CI containment check.

## Related

`practices/bug-triage-severity.md` · `practices/release-rollback.md` · `practices/git-workflow.md` · `practices/incident-postmortem.md` · `backend/data/migrations.md` · `mobile/force-update.md`
