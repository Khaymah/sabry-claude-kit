# Code review and the merge gate

- **Situation:** "review this PR", what blocks a merge, solo developer with nobody to review, an AI-written PR, review comments that argue about style, a 3,000-line PR, an urgent fix at 2 am that cannot wait for review.
- **Skip when:** a throwaway prototype that will not reach users; the client's own review process (keep the blocker list below as your personal checklist).
- **Decision:** nothing reaches `main` without a PR that passes the automated gate (typecheck, lint, tests, build, secret scan) and one review against a fixed checklist read in order of risk: security and tenant isolation, data safety (migrations, money, concurrency), correctness on edge cases, performance at 100× data, then readability; style belongs to the linter, never to review comments. The checklist below is the default when the project has none; the owner's rules and the project's conventions win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Solo: automated gate plus a self-review against the blocker list on the diff, a day after writing it where possible |
| Standard | Paying client or a team: one reviewer (or `/sabry-kit:team-review` for solo work), PR template, stale approvals dismissed, blockers vs nits marked |
| Advanced | Money at volume, regulated data, or several developers: two reviewers on auth, money and migrations, review SLA, security review for new endpoints |

## Rules

### Minimum — always, never cut

- The gate is required and cannot be skipped by admins: `bun run typecheck`, `bun run lint`, `bun test`, build, gitleaks (`devops/ci-cd.md`).
- Blockers, any one of which stops a merge:
  - A query, `UPDATE` or `DELETE` on tenant or user data without the tenant/owner condition in the query itself; load-by-id-then-compare in JS (`backend/auth/rbac.md`, `backend/data/multi-tenancy.md`).
  - A foreign or missing id that returns anything other than `404` (a `403` confirms existence).
  - Input not validated at the edge (ids, amounts, counts, lengths, dates bounded by a schema).
  - SQL built by string concatenation, or an array interpolated in `sql\`\`` (`= ANY(${Ids})`) instead of `inArray`.
  - Money as `float`/`number` arithmetic, or a money-moving call without an idempotency key (`backend/data/money.md`, `backend/reliability/idempotency.md`).
  - Read-check-write on shared rows outside an atomic `UPDATE … WHERE` or a row lock (`backend/data/concurrency.md`).
  - A secret, token or personal data in logs, URLs or error responses.
  - A migration that is not expand/contract safe for the release running beside it (`backend/data/migrations.md`).
  - An unbounded list endpoint, an N+1 loop of queries, or a network call inside a transaction.
  - Code comments other than `IMPORTANT:` and `shortcut:` (owner rule).
- Every edge case the reviewer can name either has a test or is listed in the PR as deliberately out of scope.

### Standard — adds

- PR template: what and why, how it was tested, migration and rollback notes, screenshots for UI.
- Comments are marked: `blocker:` must be fixed; `nit:` is the author's call; anything unmarked is a question. Style debates go into a lint rule or nowhere.
- New pushes after approval dismiss the approval (branch protection), so what merges is what was reviewed.
- The reviewer runs the change for UI and for any flow touching money or auth, not only reads it.
- Lockfile diffs are reviewed by the dependency rules (`practices/dependency-management.md`), not line by line.
- Review within one working day; a PR waiting longer is split or pinged, not merged unreviewed.

### Advanced — adds

- Two approvals on paths under CODEOWNERS for auth, payments and `migrations/`.
- A short threat note on every new public endpoint: who may call it, what it returns for someone else's id, its rate limit.

## Edge cases

| Case | Expected behaviour |
|---|---|
| PR adds `GET /invoices/:id` that loads by id, then checks `TenantId` in JS | Blocker: the condition moves into the query; a test asserts tenant B's session requesting tenant A's invoice gets `404` |
| PR adds `PATCH /orders/:id/status` with the tenant filter on the `SELECT` but not on the `UPDATE` | Blocker: the `UPDATE`'s `WHERE` carries `TenantId` and the allowed-from status, and `RETURNING` decides `404`/`409` |
| Data at 100×: PR lists orders with no limit and filters by a column without an index | Blocker: cursor pagination with a max page size and an index matching the filter and sort; the author shows `EXPLAIN` on seeded data at 100× rows |
| Twice / parallel: PR decrements stock after reading it in JS | Blocker: conditional `UPDATE … WHERE "Stock" >= $1 RETURNING` plus a concurrency test with two parallel requests |
| Production down at 2 am, solo, fix is one line | Merge with the gate green; if no reviewer is reachable, the owner sets required approvals to 0 for that merge and restores it right after (GitHub logs the change); a post-merge review within one working day is recorded in the PR; the gate checks are never bypassed |
| Reviewer approved, author then pushes "small cleanup" | Approval dismissed automatically; re-review covers only the new commits |
| PR is 3,000 lines | Not reviewed as one: split into a schema PR, a backend PR and a UI PR, or reviewed commit by commit if splitting would break the build |
| PR written by an AI agent | Same blockers, same gate; the reviewer additionally checks that tests assert behaviour and not the implementation the agent just wrote |
| Author and reviewer disagree on a nit | Author decides; on a blocker the owner decides, and the rule is added to the checklist or dropped |
| Migration renames a column used by the running release | Blocker: expand (add new, dual write), migrate, contract in later releases |

## Example — Standard, PR template

```markdown
## What and why

## How it was tested
- [ ] Unit or integration tests added for the new branches
- [ ] Cross-tenant: another tenant's id returns 404
- [ ] Parallel: double submit tested where state changes

## Data and release
- Migration: none / expand / contract (which release removes the old shape)
- Rollback: previous release works on the new schema? yes / no, why
- Feature flag:

## Review checklist
- [ ] Tenant or owner condition in every SELECT, UPDATE and DELETE
- [ ] Inputs bounded at the edge
- [ ] No secrets or personal data in logs, URLs or errors
- [ ] Atomic update or row lock for every read-check-write
- [ ] Lists paginated with an index; no query inside a loop; no network call inside a transaction
- [ ] Money in integer minor units; money-moving calls idempotent
```

Save as `.github/pull_request_template.md`. Mechanical blockers (array in `sql`, `parseFloat` on amounts, comments) are also grep rules from `quality/TRAPS.md` run in CI, so review time goes to what tools cannot see. Other hosts: GitLab merge request templates take the same file.

## Verify

- [ ] `[M]` Branch protection lists the gate's checks as required with "include administrators".
- [ ] `[M]` The last 10 merged PRs each have a cross-tenant test or state why none applies.
- [ ] `[S]` Pushing a commit after approval removes the approval.
- [ ] `[S]` Median time from PR open to first review is under one working day.
- [ ] `[A]` PRs touching `migrations/` show two approvals.

## Pitfalls

- **Reviewing style instead of risk** → leaks and races pass while naming is debated → blockers first, style to the linter.
- **Approving a diff without running it** → broken flows merge → run UI and money paths.
- **"Urgent" as a reason to skip the gate** → the hotfix breaks something else → skip review if you must, never the gate.
- **Huge PRs** → rubber-stamp approvals → split.

## Related

`practices/git-workflow.md` · `quality/TRAPS.md` · `quality/BASELINE.md` · `backend/auth/rbac.md` · `backend/data/multi-tenancy.md` · `backend/data/concurrency.md` · `devops/ci-cd.md`
