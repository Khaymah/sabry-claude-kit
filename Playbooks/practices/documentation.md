# Documentation: what to write and when

- **Situation:** "write the docs", README for a new developer, handing the project over to the client, a runbook for 3 am, API docs for the mobile team, "why did we choose X?", ADRs, docs that no longer match the code, code comments.
- **Skip when:** a throwaway prototype; the client mandates its own documentation format (keep the four documents below as its content).
- **Decision:** write only the four documents someone needs on day one or at 3 am, kept in the repo and changed in the same PR as the code: a README that gets a fresh clone running in at most 5 commands, a RUNBOOK for operating production, ADRs for decisions that are hard to reverse, and API docs generated from the request schemas. Code carries no comments except `IMPORTANT:` and `shortcut:` (owner rule); rationale lives in `Plan/` and ADRs. File names and section lists below are defaults when the project has none; the project's existing docs layout wins.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any project: README with run steps and env variable list, a RUNBOOK with deploy and rollback, ADR for the stack choice |
| Standard | Paying client: full RUNBOOK (restore, rotate, incidents, contacts), ADRs for every one-way decision, generated OpenAPI, handover pack |
| Advanced | Partners or a team: published API reference with changelog, architecture overview diagram kept in the repo, docs checked in CI |

## Rules

### Minimum — always, never cut

- README: what it is in two lines, prerequisites with versions, the commands to run it locally (install, env from `.env.example`, migrate, seed, dev), how to run tests. A new developer runs it without asking anyone.
- `.env.example` lists every variable with a fake value and one line of purpose; real values never appear in any document (`security/secrets.md`). Docs say where a secret lives (password manager item name), not what it is.
- RUNBOOK covers at least: deploy, rollback, where logs are, how to restart, who to call. It lives in the repo and a copy is reachable without the server (`devops/disaster-recovery-drill.md`).
- An ADR is written for every decision that is costly to reverse: stack, database, auth design, multi-tenancy model, payment provider, hosting. Not for code style or anything easy to undo.
- Docs change in the same PR as the behaviour they describe; a PR that changes a command, an env variable or an endpoint without the doc is incomplete.
- No code comments explaining what code does. Rationale goes into the ADR or `Plan/`; a non-obvious hazard gets one `IMPORTANT:` line.

### Standard — adds

- ADR format: Title, Status (Proposed, Accepted, Superseded by …), Context, Decision, Alternatives rejected and why, Consequences. Kept in `Plan/ADR/` in the project, named `NNNN-short-slug.md` and listed in `Plan/ADR/INDEX.md`. A decision that holds across projects is not kept in any one project: it goes to the owner's Shared Memory, `/owner/decisions.md`, through the `architecture-decision` skill.
- An accepted ADR is never edited to change its decision; a new ADR supersedes it and the old one's status links to it.
- API docs are generated from the zod request and response schemas (OpenAPI), so they cannot drift; hand-written prose covers only auth, error format (`backend/api/error-format.md`), pagination and rate limits.
- RUNBOOK adds: restore from backup, rotate each secret, disk full (`devops/disk-full-runbook.md`), the five alerts and their actions (`devops/monitoring-logs.md`), the incident process.
- Handover pack for the client: RUNBOOK, account list (registrar, DNS, VPS, backups, providers) with owners, the secrets list by location, ADR index, and the open `shortcut:` ledger (`/sabry-kit:kit-debt`).
- Docs in English for code and operations; client-facing guides in the client's language.

### Advanced — adds

- CI runs the README's setup commands on a fresh container weekly; a failure means the README is wrong.
- Published API reference with a changelog per version for partners (`backend/api/versioning.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Decision changed: moving rate limits from Postgres to Redis | New ADR `0012` supersedes `0007`; `0007` status becomes "Superseded by 0012"; its text is otherwise untouched |
| Two branches both add ADR `0009` | The second to merge renumbers to the next free number before merge; links are updated in the same PR |
| README says `bun run migrate` but the script is now `db:migrate` | The PR that renamed it should have changed the README; the weekly fresh-clone job (Advanced) or the next newcomer finds it and the fix is one PR |
| Public OpenAPI page lists internal admin endpoints | Admin routes are excluded from the public spec; the full spec is served only behind auth or not served in production |
| Attacker reads a public repo's RUNBOOK for server IPs, admin URLs and passwords | Docs hold no secrets or passwords; public repos hold no RUNBOOK with internal hosts; the RUNBOOK lives in the private repo or the client's private space |
| API docs example uses another tenant's real invoice id | Examples use obviously fake ids and data; real customer data never goes into docs or screenshots |
| Data at 100×: 300 ADRs after years of work | `Plan/ADR/INDEX.md` lists number, title, status in one line each; superseded ones stay but are marked |
| 400 routes make a 2 MB OpenAPI spec that the app builds on every `/docs` request | Spec generated once at build time and served as a static file with `Cache-Control` and an ETag; the app never rebuilds it per request |
| Twice / parallel: owner and developer edit the RUNBOOK in two PRs | Normal merge conflict resolved in review; the RUNBOOK is plain Markdown in the repo, never a wiki page edited in two places |
| A code comment explains a workaround for a provider bug | Moved into an `IMPORTANT:` line if a future editor could break it, otherwise into the ADR or `Plan/`; the comment hook rejects other comments |
| Client asks "why did you choose Bun?" a year later | The ADR answers with the context and the rejected alternatives at the time |

## Example — Standard, ADR and README skeleton

```markdown
# 0012 Rate limits move to Redis

- Status: Accepted (supersedes 0007)
- Date: 2026-12-03

## Context
Two app instances since November; in-memory limits let each IP through twice, and Postgres counters cost one write per request.

## Decision
Redis cache instance (allkeys-lru) holds rate-limit counters; Nginx limit_req stays as the outer wall.

## Alternatives rejected
- Postgres counters: write load at 300 requests/s on login.
- Nginx only: cannot limit per account or API key.

## Consequences
Redis becomes a dependency; when it is down, limits fail open except login and OTP, which fail closed onto the in-memory fallback limiter.
```

```markdown
# Client Portal

Orders and invoices portal for the client's B2B customers.

## Run locally
1. bun install
2. cp .env.example .env
3. bun run db:migrate
4. bun run db:seed
5. bun run dev

## Tests
bun test

## Operating production
See RUNBOOK.md. Architecture decisions: Plan/ADR/INDEX.md.
```

Other stacks: the same four documents; OpenAPI from Pydantic (FastAPI) or annotations (Laravel Scribe).

## Verify

- [ ] `[M]` A developer who never saw the project gets it running from the README alone in under 30 minutes.
- [ ] `[M]` `.env.example` lists every variable the config schema reads; `grep` finds no real secret in docs.
- [ ] `[M]` An ADR exists for the stack and the database.
- [ ] `[S]` The OpenAPI spec is generated in CI and matches the routes (contract test, `quality/testability/contract-tests.md`).
- [ ] `[S]` The RUNBOOK's restore steps were followed in the last drill without additions.
- [ ] `[A]` The weekly fresh-clone job is green.

## Pitfalls

- **Docs in a wiki separate from the code** → drift within weeks → in the repo, in the same PR.
- **Editing old ADRs** → history of why is lost → supersede.
- **Hand-written API docs** → wrong field names → generate from schemas.
- **Comments as documentation** → stale and against the owner rule → ADR, `Plan/`, or `IMPORTANT:`.

## Related

`practices/code-review.md` · `practices/git-workflow.md` · `devops/disaster-recovery-drill.md` · `security/secrets.md` · `backend/api/versioning.md` · `quality/maintainability/tech-debt.md`
