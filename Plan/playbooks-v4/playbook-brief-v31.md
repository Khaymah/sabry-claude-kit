# Brief: write new sabry-kit playbooks

Worktree: /home/user/sabry-claude-kit/.agents/scratch/v3 (do not commit; do not edit any existing file — only create the new files assigned to you, under `Playbooks/`).

Do not open anything under `/home/user/bench2`, `/home/user/bench2-new`, `/home/user/ws` or `benchmark*`: those are held-out tests of the playbooks.

Before writing each file, `ls` the Playbooks tree (and `grep -ril` a key term): if an existing playbook already covers the topic, do not duplicate it — link it, narrow your file to what it lacks, or skip the file and say so in the report.

## Read first (only these)
- Playbooks/_template.md — the exact structure and limits (≤160 lines, English, no code comments in examples).
- Playbooks/backend/data/money.md and Playbooks/backend/data/concurrency.md — the quality bar and tone.
- Playbooks/INDEX.md (Project level section), Playbooks/backend/INDEX.md and Playbooks/domains/INDEX.md, to link existing playbooks instead of repeating them (do not edit any INDEX or routes.json).

## Size and the lean excerpt
- Aim for 90–140 lines. Strong models get only two parts injected: the **Decision** line and the **Edge cases** table, so the Decision must be one or two self-contained sentences that state the choice, and every edge-case row must stand on its own (no "see above").
- 6–12 edge-case rows. Each row is a concrete input, state or timing and the exact expected behaviour (status code or outcome), so a test can be written from it.

## What makes a playbook worth its context
- Only what is opinionated or what models get wrong. No textbook prose. Each rule one imperative, testable line.
- The value is in the **Edge cases** table: the non-obvious states and timings a strong model forgets (parallel double action, 100× data, retries, partial failure, old rows that violate a new rule, tenant leaks, boundary values, time zones/day boundaries in Africa/Cairo, integer overflow, huge ids). Rows "Data at 100×" and "Twice / parallel" are required.
- **Precedence (mandatory wording style):** concrete conventions (response shape, status codes, field names, id type, rounding rule, number type on the wire) are defaults "when the project has none"; the owner's stated rule and the project's existing code win. Safety invariants stay absolute: tenant filter on every query, atomic read-check-write or row lock, validation at the edge, integer minor units for money, idempotency for money-moving calls.
- Link existing playbooks (`backend/data/money.md`, `backend/data/concurrency.md`, `backend/data/multi-tenancy.md`, `backend/reliability/idempotency.md`, `backend/reliability/background-jobs.md`, `backend/data/audit-log.md`, `backend/auth/rbac.md`) instead of repeating them.
- Example section: Bun + Hono + Drizzle + PostgreSQL, PascalCase identifiers (tables, columns, functions, variables), short, correct, compiles in principle, no comments.
- Egypt context where relevant (EGP piasters, Africa/Cairo, VAT 14%, Egyptian payment methods) but not forced.

## Report back (≤40 lines)
1. Files created (path, line count).
2. For each file, a routes.json entry: `"<path relative to Playbooks>": [8–14 lowercase keywords]` — specific English phrases plus Egyptian-Arabic phrases a requester would actually type (Arabic without diacritics; use ا not أ/إ, ي not ى, ه not ة). Never a generic word ("api", "data", "user", "فلوس" alone) that would match every request.
3. For each file, one INDEX row: `| Situation in requester words | relative path |`.
4. One line: any rule you were unsure about.

## v3.1 bar: best performance, no holes (the owner relies on these most of the time)
Every file you write must pass these, and say how in its rules or edge rows:
- **Security:** at least one edge row for an attacker or a cross-tenant/IDOR attempt (another tenant's id → 404, never 403 or a leak), and input validation at the edge (bounds on ids, amounts, counts, string lengths, dates). No secrets in logs, URLs or errors. Raw SQL only through parameters.
- **Performance:** at least one edge row with a concrete scale (rows, requests/s, payload size) and the index, query shape or batching that keeps it fast. No N+1, no unbounded list, no `SELECT *` on wide tables in hot paths, no work inside a transaction that waits on the network.
- **Lessons from the last review round (do not repeat these bugs):**
  - Drizzle: an array inside `sql\`...\`` expands to `($1, $2)`; use `inArray(...)` (it handles the empty array), never `= ANY(${arr})`.
  - pg-boss v10+ (current 12): `import { PgBoss } from "pg-boss"`; `singletonKey` dedupes only on a queue created with policy `short`, `singleton`, `stately` or `exclusive`, never on the default `standard`. A unique index on your own row is the real guard.
  - Exclusion constraints with `=` on scalar columns need `CREATE EXTENSION btree_gist`.
  - Every UPDATE and DELETE carries the tenant filter, not only SELECTs.
  - Unique keys over nullable columns need `NULLS NOT DISTINCT` (PG15+) or a fixed sentinel.
  - Partial unique indexes must match the soft-delete and status rules.
  - Lock (or conditionally update) before the read that decides a write; with `FOR UPDATE` plus a join, re-check the joined data in a second statement.
  - Africa/Cairo has DST again (since 2023): never a fixed +02:00.
  - Rates, taxes and legal values are dated table rows confirmed by the owner's accountant or lawyer, never fixed facts in code.
  - Error/status codes in edge rows must match the example code exactly.
