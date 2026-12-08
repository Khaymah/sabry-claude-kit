# Definition of done for client deliverables

- **Situation:** "is it done?", "90% done" for three weeks, marking a milestone complete to invoice it, the feature works on your machine but not on staging, done except Arabic, done but the client has not tested, a subcontractor or AI agent says "finished", what must be true before you tell the client.
- **Skip when:** the per-task code checks (typecheck, tests, lint by task type) are `Reference/definition-of-done.md`, which this file builds on and does not repeat; acceptance testing itself is `quality/testability/uat-checklists.md`.
- **Decision:** a SCOPE line is done only when it is merged through the gate, deployed to staging from the release artifact, meets every acceptance criterion in both languages and on the client's devices, has passed its own edge cases (another tenant's id, double submit, the large-data case), carries its docs and changelog line, and has no open S1 or S2; a milestone is invoiced when all its lines are done and demoed, and "done" is never reported in percentages. The checklist below is the default when the project has none; the contract's acceptance terms win.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any client work: merged, on staging, acceptance criteria met, task-level DoD from `Reference/` |
| Standard | Paying client: edge cases proven, RTL and devices checked, docs and changelog, demoed, milestone invoice rule |
| Advanced | SLA or regulated client: performance budget measured, security review recorded, client sign-off per line |

## Rules

### Minimum — always, never cut

- The task-level checks of `Reference/definition-of-done.md` pass for every change in the line.
- Merged to `main` through the PR gate (`practices/code-review.md`) and running on staging from the same artifact production would get (`practices/release-rollback.md`).
- Every acceptance criterion of the SCOPE line is checked on staging, not locally, and the result is written next to the line.
- Security floor proven, not assumed: every new endpoint validates input, filters by tenant or owner in the query, and returns `404` for another tenant's id, with a test.
- Status is binary per line: `Not started`, `In progress`, `Done`, `Blocked (on whom)`. No percentages; "90% done" is reported as `In progress` with what remains.

### Standard — adds

- Arabic and English (or whatever languages the scope names) both complete; RTL layout checked; no untranslated keys.
- Checked on the devices and browsers listed in the scope's non-functional line, including the client's printer if the line prints.
- The line's edge cases are covered: double submit or two users at once on any state change, the large-data case (a list over a seeded 100,000-row table paginates with a capped page size, a report over 366 days is refused), empty, loading and error states.
- Docs touched in the same PR: README or RUNBOOK if setup or operations changed, API docs if an endpoint changed (`practices/documentation.md`).
- A client-facing changelog line exists for the release that ships it.
- Demoed to the decision maker on staging; a milestone is invoiced when every line in it is `Done` and demoed, or as the contract defines.

### Advanced — adds

- Response time of the line's main endpoints measured against the agreed budget on production-sized data (`quality/performance/api-latency-budgets.md`).
- A recorded security review for lines that add endpoints, roles, uploads or money movement (`security/threat-modelling.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Feature works locally, fails on staging because of a missing env variable | Not done; the variable is added to the deploy config and the env check, then re-verified on staging |
| Everything works in English; Arabic labels show translation keys | Not done; the line stays `In progress` until both languages are complete |
| New endpoint has no test for another tenant's id | Not done; the test asserting `404` for tenant B requesting tenant A's record is added (`quality/testability/tenant-isolation-tests.md`) |
| Data at 100×: list page tested with 20 rows; client has 80,000 | Not done until it is checked with a seeded 100,000-row table: paginated, capped page size, index used (`quality/performance/query-performance.md`) |
| Twice / parallel: "submit order" tested with one click only | Not done until a double click and two parallel requests produce one order (`backend/reliability/idempotency.md`) |
| Subcontractor or AI agent reports "finished, all tests pass" | Not done until CI is green on the merged commit and you checked the acceptance criteria on staging yourself (`practices/working-with-ai-agents.md`) |
| Client has not tested within the agreed window | Status is `Done, awaiting acceptance`; what silence means is the contract's clause, not an assumption |
| Line done but blocked by the client's missing live payment keys | Marked `Blocked (client: live keys)`, with the date asked; built and tested against the sandbox |
| The same SCOPE line appears in two milestones' invoices | Each line is invoiced once; the milestone list is checked against earlier invoices before sending |
| Done line later shows a bug in UAT | Line goes back to `In progress` for that bug; the defect follows `practices/bug-triage-severity.md` |

## Example — Standard, line status record

```markdown
| Line | Status | Staging build | Acceptance | Edge cases | Docs / changelog | Demoed |
|---|---|---|---|---|---|---|
| SCOPE-12 POS sale | Done | v2026.02.18.1 | 4/4 pass (AR, EN, Chrome Win 10, 80 mm printer) | 404 cross-branch test, double submit test, 10k products search | RUNBOOK printer section · changelog "نقطة البيع" | 2026-02-19 |
| SCOPE-13 Refunds | In progress | — | 2/5 | refund above paid amount → 409 pending | — | — |
| SCOPE-09 Paymob | Blocked (client: live keys, asked 2026-02-02) | v2026.02.18.1 | sandbox 5/5 | webhook replay test | — | sandbox only |
```

## Verify

- [ ] `[M]` Every line marked `Done` names the staging build it was verified on.
- [ ] `[M]` No status report in the project uses percentages for a line.
- [ ] `[S]` Every `Done` line lists its edge-case tests and a changelog entry.
- [ ] `[S]` Invoiced milestones contain only `Done` and demoed lines, each invoiced once.
- [ ] `[A]` Lines with new endpoints have a recorded latency measurement and security review.

## Pitfalls

- **Done = merged** → the client finds it broken on staging → done is verified on staging.
- **Percent-complete reporting** → weeks at 90% → binary status with what remains.
- **Happy path only** → double orders and cross-branch leaks in UAT → edge cases are part of done.
- **Invoicing before demo** → disputes over what was delivered → demo, then invoice.

## Related

`Reference/definition-of-done.md` · `quality/testability/uat-checklists.md` · `practices/code-review.md` · `practices/release-rollback.md` · `practices/documentation.md` · `quality/testability/tenant-isolation-tests.md`
