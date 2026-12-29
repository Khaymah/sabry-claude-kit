# Requirements — TBD (project name)

> Template for `Plan/Project/02-requirements.md`. Closes gate G2. Sources: Playbooks/practices/requirements-scoping.md, Playbooks/practices/estimation.md, Roles/Business-Analyst.md
> Write it in the owner's language, headings and labels too; ids, status words, `TBD`, `Open:` and `N/A:` stay as written. Replace every `TBD`. A part that does not apply says `N/A: <reason>` once, a table in one row. Keep the order of the headings. Scope line detail holds only the lines that need more than their acceptance criteria in `01-scope.md`: it does not repeat that document.
> Delete this note when the document is written.

## Non-functional numbers

| Measure | Value |
|---|---|
| Users at launch and in one year | TBD (two numbers, and peak at the same time) |
| Data size | TBD (rows per year of the biggest table, file storage) |
| Devices and browsers | TBD (list with minimum versions) |
| Languages and direction | TBD (languages, right-to-left or left-to-right) |
| Uptime | TBD (percentage or allowed downtime per month) |
| Speed | TBD (slowest acceptable time for the key action) |
| Data retention | TBD (how long, and what happens after) |

## Business rules

| Id | Rule | Applies to | Confirmed by |
|---|---|---|---|
| TBD (BR-01) | TBD (condition and outcome, with numbers) | TBD (SCOPE line numbers) | TBD (name and date) |

## Permission matrix

- All roles: TBD (every role, including admin, support and visitors)

| Role | SCOPE line | Allowed actions | Records visible |
|---|---|---|---|
| TBD (one row per role and line) | TBD (line number) | TBD (view, create, edit, delete, approve or none) | TBD (own, branch, company or all) |

## Scope line detail

### SCOPE-01 — TBD (same title as in 01-scope.md)

- Detail: TBD (steps, fields and validations)
- Edge cases: TBD (empty, duplicate, concurrent, over limit, and the expected behaviour)
- Data touched: TBD (records read and written, marking personal or money data)

## Reports

| SCOPE line | Columns | Filters and grouping | Totals and export | Longest date range |
|---|---|---|---|---|
| TBD (line number, or N/A when no line is a report) | TBD (list) | TBD (list) | TBD (totals, file format) | TBD (days) |

## User journeys

| Journey | Role | Steps | Failure path |
|---|---|---|---|
| TBD (name) | TBD (role) | TBD (start to result, with SCOPE line numbers) | TBD (what goes wrong and what the user can do) |

## Integrations

| Service | Purpose | Data exchanged | Access needed | If it is down |
|---|---|---|---|---|
| TBD (name) | TBD (SCOPE line numbers) | TBD (in and out) | TBD (sandbox and live keys, owner, date) | TBD (expected behaviour) |

## Client-supplied data

| Data | Format | Owner | Due date | Quality check |
|---|---|---|---|---|
| TBD (content or records to load) | TBD (template or export) | TBD (name) | TBD (YYYY-MM-DD) | TBD (who cleans and how it is verified) |

## Legal and compliance

- Requirement: TBD (tax, privacy or sector rule, confirmed by whom and when)

## Traceability (Advanced)

| Source requirement | SCOPE lines | Acceptance test |
|---|---|---|
| TBD (tender or contract reference) | TBD (line numbers) | TBD (test scenario id) |

## Open questions

| Question | Who answers | Needed by |
|---|---|---|
| TBD (question, or N/A with the reason) | TBD (name) | TBD (date, or the gate it blocks) |

Rules: Playbooks/practices/requirements-scoping.md
