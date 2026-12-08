# Git workflow: branches, commits, merging

- **Situation:** "which branching model", commit message format, PR too big to review, a long-lived feature branch that never merges, hotfix while `main` has unreleased work, two migrations colliding, someone committed a secret or a database dump, force push lost commits.
- **Skip when:** the client's team already has a written git process: follow it and keep only the safety rules (no secrets, protected `main`, no AI attribution).
- **Decision:** trunk-based: short-lived branches off `main` (merged within 3 days), one PR per change squash-merged with a Conventional Commit title, `main` protected and always deployable, releases are tags on `main`, and unfinished work hides behind a flag instead of a long branch. Branch names, PR size limit and title format are defaults when the project has none; the owner's rules and the existing history win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Solo or two people: branches + PRs, protected `main`, Conventional Commit titles, secret scanning |
| Standard | Paying client or a team: required checks, squash merge, PR size limit, CODEOWNERS on sensitive paths, release tags |
| Advanced | Several developers merging daily: merge queue, signed commits and tags, required second review on auth, money and migrations |

## Rules

### Minimum — always, never cut

- Never commit secrets, `.env*`, database dumps, customer exports or uploads. `.gitignore` lists them before the first commit; gitleaks runs as a pre-commit hook and in CI (`security/secrets.md`).
- `main` is protected: no direct push, no force push, no deletion. Everyone, including the owner, merges through a PR.
- Commit and PR text are English, in the imperative (`fix(orders): reject refunds above the paid amount`). No AI attribution of any kind: no `Co-Authored-By` naming an AI, no "Generated with" footer, no session links; author and committer are the owner.
- Force push only to your own branch and only with `--force-with-lease`.
- The lockfile (`bun.lock`) and generated migration files are committed with the change that needs them.
- Never rewrite published history to "remove" a secret and call it fixed: rotate first, rewrite second.

### Standard — adds

- Branch names `feat/…`, `fix/…`, `chore/…`, `hotfix/…`; branch from up-to-date `main`.
- PR size: at most about 400 changed lines excluding lockfiles, generated code and snapshots; bigger work splits into stacked PRs or ships behind a flag (`domains/saas/feature-flags.md`).
- Squash merge only; the PR title becomes the commit, so it follows `type(scope): summary` with `feat`, `fix`, `perf`, `refactor`, `chore`, `docs`, `test`, and `!` for breaking changes.
- Required checks before merge: typecheck, lint, tests, build, secret scan (`devops/ci-cd.md`); "require branches to be up to date" on.
- CODEOWNERS for `.github/`, deploy scripts, `migrations/` and auth code, so those always get the owner's review.
- Release = annotated tag on `main`, in the version format of `practices/release-rollback.md` (date-based for apps, semver for libraries). A hotfix branches from `main`; only if `main` holds unreleasable work does it branch from the last tag, get its own tag, and get cherry-picked back to `main` the same day.

### Advanced — adds

- Merge queue instead of "up to date" rebases when several PRs land per hour.
- Signed commits and tags (SSH signing) required on `main`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Hotfix needed while `main` has a merged, unreleased migration | Branch `hotfix/…` from the last release tag, fix, tag the next release version there (format from `practices/release-rollback.md`), deploy, cherry-pick to `main` the same day; `main`'s migration is not dragged into production |
| Two PRs each add migration `0042_*` | The second to merge rebases and regenerates its migration (`0043_*`) and the journal; never hand-edit the other PR's migration |
| PR reverted after merge, and it contained a migration | `git revert` removes the code only; the schema change stays and a new forward migration undoes it if needed (`backend/data/migrations.md`) |
| A database dump with customer data was pushed to the remote | Treat as a personal-data leak: remove access, rotate credentials in it, purge with `git filter-repo`, force-push with the owner's approval, and follow `security/personal-data.md` for notification |
| Attacker opens a PR from a fork that edits `.github/workflows` to print secrets | CI uses `pull_request` (no secrets for forks), never `pull_request_target` that checks out the PR's code; CODEOWNERS blocks merging workflow changes without the owner, and the PR is closed |
| A feature branch is 3 weeks old with 2,000 changed lines | Stop: merge the finished parts behind a flag in small PRs; the branch is not merged as one PR |
| Data at 100×: team grows from 1 to 10, 50 PRs a week | Merge queue and CODEOWNERS keep `main` green; required checks finish under 10 minutes (cached install, sharded tests) or people bypass them |
| Twice / parallel: two PRs pass separately but break `main` together | "Up to date before merge" (or the merge queue) runs checks on the combined result; the second PR waits |
| `git push --force` overwrote a teammate's commits on a shared branch | Recover from the reflog of whoever has them; prevent with `--force-with-lease` and by not sharing branches |
| Commit message carries a `Co-Authored-By` naming an AI | The commit-msg hook rejects it before the commit exists; already pushed on a branch: amend before merge |

## Example — Standard, commit-msg hook in Bun

```ts
const File = Bun.argv[2]
const Message = await Bun.file(File).text()
const Title = Message.split("\n")[0] ?? ""
const TitleRule = /^(feat|fix|perf|refactor|chore|docs|test|build|ci|revert)(\([a-z0-9-]+\))?!?: \S.*$/
const Forbidden = [/co-authored-by:.*(claude|gpt|copilot|anthropic|openai)/i, /generated (with|by) .*(claude|gpt|copilot|\bai\b)/i, /claude\.ai\/code/i, /🤖/u]

const Errors: string[] = []
if (!Title.startsWith("Merge ") && (!TitleRule.test(Title) || Title.length > 72)) Errors.push("title must be `type(scope): summary`, at most 72 characters")
if (Forbidden.some((R) => R.test(Message))) Errors.push("remove AI attribution lines")
if (Errors.length > 0) {
  console.error(Errors.join("\n"))
  process.exit(1)
}
```

```bash
gh api -X PUT "repos/$Owner/$Repo/branches/main/protection" --input - <<'JSON'
{
  "required_status_checks": { "strict": true, "contexts": ["check"] },
  "enforce_admins": true,
  "required_pull_request_reviews": { "required_approving_review_count": 0, "require_code_owner_reviews": true, "dismiss_stale_reviews": true },
  "restrictions": null,
  "allow_force_pushes": false,
  "allow_deletions": false
}
JSON
```

Install the hook with the project's hook manager (`lefthook` or `simple-git-hooks`) as `bun scripts/commit-msg.ts $1`. Solo projects keep `required_approving_review_count` at 0, set `require_code_owner_reviews` to `false` (GitHub never lets an author approve their own PR, so with `enforce_admins` the owner could not merge), and self-review against `practices/code-review.md`. Other hosts: GitLab protected branches and push rules give the same controls.

## Verify

- [ ] `[M]` `git push origin main` from a laptop is rejected; a force push to `main` is rejected.
- [ ] `[M]` Committing a file containing a fake AWS key fails in the pre-commit hook and in CI.
- [ ] `[M]` `git log --format=%B -n 200 | grep -iE 'co-authored-by:.*(claude|gpt)|generated with'` finds nothing.
- [ ] `[S]` The last 20 merged PRs are squash commits with Conventional titles; the median PR is under 400 lines.
- [ ] `[S]` A PR touching `.github/` cannot merge without the code owner.
- [ ] `[A]` `git verify-tag` passes on the last release tag.

## Pitfalls

- **Long-lived feature branches** → painful merges and stale reviews → small PRs behind flags.
- **"Removing" a secret with a new commit** → it stays in history and clones → rotate, then purge.
- **Hotfix branched from a `main` with unreleased migrations** → untested schema change ships in an emergency → branch from the release tag.
- **Merge commits plus squash plus rebase mixed** → unreadable history, broken `git bisect` → squash only.

## Related

`practices/code-review.md` · `practices/release-rollback.md` · `devops/ci-cd.md` · `security/secrets.md` · `backend/data/migrations.md`
