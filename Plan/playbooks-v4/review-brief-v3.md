# Review brief: new playbooks (sabry-kit v3)

Worktree: `/home/user/sabry-claude-kit/.agents/scratch/v3` (branch feat/kit-v3). Work only inside `Playbooks/`.
Never read `/home/user/bench2`, `/home/user/bench2-new`, `/home/user/ws`, or anything named `benchmark*`.

Goal: every file in your group is correct, self-consistent and useful to a coding model that sees only its Decision line and edge-case rows (the hook injects those first, under a 4K budget). Fix problems in place in YOUR group's files only. Do not edit INDEX.md, routes.json, or any file outside your group; report those instead.

Read first: `Playbooks/_template.md`, `Playbooks/INDEX.md` (levels), and `Playbooks/backend/data/money.md` as a quality reference.

Check each file for:
1. Template shape: Situation, Skip when, Decision, levels (Minimum / Standard / Advanced), Edge cases table, Example, Verify, Pitfalls, Related. 90–140 lines.
2. Decision line: stands on its own, one clear choice, says the owner's or project's existing convention wins.
3. Edge-case rows: 6–12, each understandable alone (no "see above", no "as in rule 3"), includes "Data at 100×" and "Twice / parallel", each with a concrete expected outcome.
4. Technical correctness: SQL/PostgreSQL (constraints, locking, generated columns, exclusion constraints, IMMUTABLE functions), Drizzle and Hono APIs that exist, Bun APIs that exist, money as integer minor units, time zones (Africa/Cairo has DST again since 2023). Code has no comments (only `IMPORTANT:` or `shortcut:` are allowed).
5. Facts: Egyptian legal rates, brackets, caps, form names and ETA details must never be stated as fixed facts; they belong in a table with an effective date, marked "confirm with the owner's accountant/lawyer". Remove or soften any invented specific (law numbers, percentages, code lists) you cannot confirm.
6. Contradictions: read every playbook a file links to under Related or inline; the new file must not contradict it (status codes, rounding, idempotency, statuses). Links must point to files that exist.
7. Overlap: if two files in your group (or a file and an existing playbook) give different rules for the same situation, make the narrower one defer to the other.

Definition of done: every file in your group checked; fixes applied; `python3 -m unittest hooks/test_playbook_route.py` passes from the worktree root.

Report (under 30 lines): number of files changed, the 5–10 most important fixes (file: what was wrong → what it says now), and anything outside your group that needs a change.

## Round 2 (you are the second, independent reviewer)

A first reviewer already fixed these files. Do not redo their work; look for what they missed, and check their fixes did not break anything:
- Read each file end to end as the coding model would: does the Decision line plus the edge rows alone lead to correct code? If a row only makes sense after reading the rules, rewrite it.
- Re-check every SQL and code example line by line (Drizzle `sql` template behaviour with arrays: use `inArray` or `IN ${arr}`; pg-boss v12 named export and queue policies for singletonKey; exclusion constraints need `btree_gist`; partial unique indexes vs soft delete; tenant filter on every query including UPDATE/DELETE; locks taken before reads that decide a write).
- Check that every number in an edge row matches the rules and the example (rates, rounding, status codes, error codes).
- Check consistency across files in your group that share a concept (same table names, same status codes, same rounding rule).
