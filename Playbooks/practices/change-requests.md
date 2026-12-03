# Change requests and scope creep

- **Situation:** "just one small thing" on WhatsApp at 11 pm, "it was obviously included", twenty one-hour requests that add up to three weeks, a change the week before go-live, the client approves on a call and disputes the invoice later, removing a feature after it was built, "is this a bug or a new feature?".
- **Skip when:** a defect against a signed SCOPE line (that is a bug: `practices/bug-triage-severity.md`); an internal product with no contract (prioritise the backlog instead).
- **Decision:** anything that is not traceable to a signed SCOPE line, or that changes a line's acceptance criteria, is a change request: logged with an id, estimated in hours, price and effect on the delivery date, and approved in writing by the decision maker before any work starts; items under 2 hours are batched against a pre-agreed monthly bucket, nothing is absorbed silently, and a change that touches security or money carries its risk note. The bucket size, rate and approval channel are defaults when the contract has none; the signed contract's change clause wins.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any client work with a signed scope: CR log, written approval, date effect |
| Standard | Fixed-price project: change bucket in the contract, CR classification rules, phase-2 list, migration and money impact in the estimate |
| Advanced | Enterprise or tender: change control meeting, versioned scope, CRs priced by the contract's rate card |

## Rules

### Minimum — always, never cut

- Classify every request within one working day: bug (signed line, behaviour violates its acceptance), change request (no line, or new acceptance), question, or out of scope entirely.
- A CR has: id (`CR-07`), requester, what and why, affected SCOPE lines, estimate (`practices/estimation.md`), price, date effect, status (`Proposed`, `Approved`, `Rejected`, `Deferred`, `Done`).
- No work before written approval by the decision maker (email, signed PDF, or approval in the tracker). A voice yes is followed by a written confirmation the same day; without the written yes nothing starts.
- The date effect is always stated, even when the client pays: more work moves the delivery unless the client also removes something.
- Your own gold-plating counts too: features nobody asked for are not built, even for free; they become questions or CRs.
- A CR that weakens a control (show all branches to everyone, disable OTP, skip approvals) carries a written risk note signed by the decision maker; tenant isolation, validation at the edge and password storage are never weakened by any CR.

### Standard — adds

- The contract carries a change bucket (default 10% of the build hours) at the agreed hourly rate; small CRs (under 2 h each) draw from it and are listed in the monthly status; beyond the bucket, CRs are quoted individually.
- CRs raised during UAT are logged and do not block sign-off (`quality/testability/uat-checklists.md`); they are scheduled after go-live unless the decision maker trades them for scope.
- A CR that changes the data model includes the migration, backfill and test effort (`backend/data/migrations.md`, `backend/data/data-backfills.md`).
- A CR that changes money, tax or rounding comes with expected values computed by the client's accountant before work starts.
- From two weeks before go-live, only CRs that the decision maker marks as launch blockers are accepted; the rest go to the phase-2 list.

### Advanced — adds

- Change meeting every two weeks with the sponsor; the scope document is re-versioned after each approved batch.
- CR pricing from the contract's rate card per role, not from hours alone.

## Edge cases

| Case | Expected behaviour |
|---|---|
| "Just a small thing" on WhatsApp at 11 pm | Next working day: logged as `CR-n` with an estimate; reply in the group with the id and the estimate; nothing built that night |
| Client says the export to Excel was "obviously included" | Check the signed lines: if absent, CR; if our wording was ambiguous, the owner decides whether to absorb it and the scope wording is corrected |
| Twenty requests of about one hour each over a month | Batched against the change bucket and listed in the monthly status; when the bucket is spent, the next ones are quoted before work |
| Client approved a CR on a call, then disputes the invoice | Prevented: work starts only after the written approval, which is attached to the invoice line |
| Change requested 5 days before go-live | Deferred to after go-live unless the decision maker marks it a blocker in writing and accepts the new date |
| Client removes a feature that is half built | Credit only for the unbuilt part; the built part is invoiced; code is removed or flagged off, never left half-reachable |
| CR: "let every employee see all branches' sales" | Built as a permission the decision maker grants per role, with the signed risk note; another branch's record stays "not found" (`404`) for roles without it |
| Data at 100×: CR "export all invoices to Excel" for a client with 2 million invoices | Estimated as a background export with a 366-day range limit and a download link (`backend/files/import-export.md`), not a synchronous endpoint that loads the table |
| Twice / parallel: the same change requested by the branch manager and the accountant in different words | One CR, both linked; the decision maker approves once |
| Approved CR changes a VAT or discount rule mid-project | Expected amounts from the client's accountant are attached to the CR; old invoices keep their stored totals; the rule applies from a dated setting (`domains/billing/vat-egypt.md`) |

## Example — Standard, change request

```markdown
CR-07 — Export sales to Excel per branch
Requested by: <branch manager>, 2026-02-11, WhatsApp · Decision maker: <name>
Classification: change request (no SCOPE line covers exports; SCOPE-20 lists on-screen report only)
What: Excel export of the sales report with the same filters; at most 366 days per export; background job, link by email
Affected: SCOPE-20 · new permission "ExportSales"
Estimate: 6–10 h · Price: 8 h × <rate> = <amount> · Draws from change bucket: no (bucket 32/40 h used)
Date effect: delivery of milestone 3 moves from 2026-03-01 to 2026-03-03
Risk note: exports contain customer phone numbers; only roles with "ExportSales" can run them
Status: Proposed → Approved by <name> by email on 2026-02-12
```

## Verify

- [ ] `[M]` Every merged PR in the last month links a SCOPE line, a bug, or an approved CR.
- [ ] `[M]` Every approved CR has a written approval and a stated date effect.
- [ ] `[S]` The monthly status lists bucket hours used and remaining.
- [ ] `[S]` No CR was started in the two weeks before go-live without a blocker mark.
- [ ] `[A]` The scope document version increases after each approved CR batch.

## Pitfalls

- **Absorbing small requests to keep the client happy** → three unpaid weeks and a missed deadline → log and batch.
- **Estimating price but not the date** → the client expects the same delivery date → always state the date effect.
- **CRs fixed during UAT** → sign-off never arrives → log, defer, sign off.
- **Verbal approvals** → invoice disputes → written yes before work.

## Related

`practices/requirements-scoping.md` · `practices/estimation.md` · `practices/bug-triage-severity.md` · `quality/testability/uat-checklists.md` · `backend/data/migrations.md` · `backend/files/import-export.md`
