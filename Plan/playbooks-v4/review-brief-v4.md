# Review brief: v4 playbooks (sabry-kit)

Worktree: `/home/user/sabry-claude-kit/.agents/scratch/v3` (branch `feat/playbooks-v4`). Work only inside `Playbooks/`.
Never read `/home/user/bench2`, `/home/user/bench2-new`, `/home/user/ws`, or anything named `benchmark*`.
Do not run `git add`, `git commit` or `git push`; the coordinator commits. Do not edit `INDEX.md` files, `routes.json`, hooks, or any file outside your assignment; report those instead.
Use a private scratch folder `/home/user/sabry-claude-kit/.agents/scratch/rv4-<group>/` for anything you run. No secrets or passwords inline in examples (env vars or CI secrets only).

Read first, in this order:
1. `/home/user/sabry-claude-kit/.agents/scratch/review-brief-v3.md` (checks 1–7, definition of done).
2. `/home/user/sabry-claude-kit/.agents/scratch/review-brief-v31.md` (checks 8–12 and the cross-kit decisions in its Round 2 section).
3. `/home/user/sabry-claude-kit/.agents/scratch/playbook-brief-v4.md` (the cross-kit decisions the writers were given).
4. `Playbooks/_template.md` and `Playbooks/backend/data/money.md` as the quality reference.

The owner relies on these playbooks most of the time. The bar: best possible performance, no bugs, no security holes. A coding model usually sees only the Decision line and the edge-case rows, so those must lead to correct code on their own.

## Your files
The list is the `files[].path` entries of `/home/user/sabry-claude-kit/.agents/scratch/v4-reports/<group>.json` (your group name is in your prompt). You may edit only those files. Other reviewers are editing other groups at the same time.

## Checks added for v4
13. **Size:** at most 160 lines. If a file is over, cut repetition, never an edge row.
14. **Required rows:** "Data at 100×", "Twice / parallel", and one attacker or cross-tenant row, each with a concrete outcome that the example code really produces.
15. **Run it when you can:** if an SQL or TypeScript example is non-trivial (constraint, lock, window, recursive query, generated column), run it against a local PostgreSQL or `bun` in your private scratch folder. Fix what fails. Say in the report which examples you ran and which you could not.
16. **Shared names:** when your file uses a table, helper, status or error code that another playbook defines, open that playbook and use its exact name and shape. Never define a second version. If the other file is wrong, report it; do not fork.
17. **Library facts:** any version-specific claim (flag, config key, export name, default) you cannot confirm from installed packages or official docs is softened to "check your version" or removed. Report the ones you confirmed and how.
18. **Legal and money facts:** Egyptian or Gulf rates, caps, deadlines, form names are never fixed facts; they sit in a dated settings table and the row says "confirm with the owner's accountant/lawyer".
19. **Known traps (fix on sight):**
    - Drizzle 0.45 `DrizzleQueryError.message` contains the SQL and all bound parameters: never log or return the raw error; log `Cause.code` and a query label.
    - drizzle-orm 0.44+ wraps driver errors: the PostgreSQL code (`23505`, `40001`, `23P01`) is on `err.cause.code`; an example that reads only `err.code` never catches the violation. Check `cause` first.
    - The postgres driver throws when a JS `Date` is interpolated in a raw `sql` template: pass `toISOString()` with `::timestamptz`.
    - A parameterised expression repeated in `SELECT` and `GROUP BY` is two different parameters to PostgreSQL: group by ordinal or a subquery.
    - An untyped parameter under `SELECT DISTINCT` or `UNION` becomes `text`: cast it.
    - `Deprecation` header is `@<unix seconds>` (RFC 9745), not `true`.
    - No crontab lines: scheduled work is a systemd timer or pg-boss schedule.
    - `/health` (liveness) never touches the DB; `/ready` does.
20. **Followups:** read `Plan/playbooks-v4/followups.md`. Resolve every item that concerns one of YOUR files (lines tagged with your group name, and any line naming one of your files). Items about files outside your list are not yours: leave them, a later consistency pass owns them.

## Report (under 40 lines), and a JSON file
Write `/home/user/sabry-claude-kit/.agents/scratch/v4-reviews/<group>.json` through bash (the Write tool refuses that path):
`{"changed":["path", ...],"fixes":[{"file":"","was":"","now":""}],"ran":["what you executed"],"outside":["file: change needed elsewhere"],"owner":["question only the owner or their accountant/lawyer can answer"],"routes":[{"path":"","keywords":["changed keywords only"]}]}`
Then hand back: number of files changed, the 5–10 most important fixes, the followups you closed, and anything outside your files.
