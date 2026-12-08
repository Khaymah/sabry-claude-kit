# Cost centres

- **Situation:** "مراكز التكلفة", expenses and revenue per branch, department, project or vehicle, P&L per branch, "which branch is losing money", splitting one bill across departments, distributing shared rent or head-office cost to branches, a line posted to the wrong cost centre.
- **Skip when:** the owner only needs P&L per legal company (that is separate books, `domains/accounting/intercompany.md`), or one branch exists and nobody asks for a split.
- **Decision:** a cost centre is a dimension on each journal line (`CostCentreId`), never an extra account per branch; each account states whether a cost centre is `Required`, `Optional` or `None`, the posting function enforces it, and per-centre balances are kept in a summary table updated in the posting transaction; shared costs move between centres only through posted, balanced allocation entries. Centre codes, the tree, account policies and allocation keys the owner or accountant defines win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Branch or department tag on expense lines, P&L per centre |
| Standard | Policy per account, centre tree, split lines, reclassification entries, per-centre summary |
| Advanced | Periodic allocation of shared costs by keys or drivers, several dimensions (centre + project) |

## Rules

### Minimum — always, never cut

- `CostCentres (Id, TenantId, Code, Name, NameAr, ParentId, IsPosting, IsActive, Version)` unique `("TenantId", "Code")`; `JournalLines.CostCentreId` nullable, foreign key `ON DELETE RESTRICT`.
- `Accounts.CostCentrePolicy` in (`Required`, `Optional`, `None`); default `Required` for Expense, `Optional` for Income, `None` for balance-sheet accounts.
- Checked inside the posting transaction for every line: missing on `Required` → 422 `COST_CENTRE_REQUIRED`; present on `None` → 422 `COST_CENTRE_NOT_ALLOWED`; header, inactive, unknown or another tenant's centre → 422 `COST_CENTRE_NOT_POSTABLE`.
- Document lines carry the centre (from the branch, department, employee or project) and the entry builder copies it to the journal line; nobody picks it after posting.
- A posted line's centre is never edited: a reclassification is a new posted entry (credit the old centre, debit the new one, same account), `SourceType = 'CostCentreReclass'`.
- A centre with lines is never deleted, only deactivated (409 `COST_CENTRE_IN_USE`).

### Standard — adds

- `CostCentrePeriodBalances (TenantId, AccountId, CostCentreId, PeriodId, DebitMinor, CreditMinor)` upserted by relative increments in the posting transaction, rows sorted by `(AccountId, CostCentreId)` before the upsert (`backend/data/concurrency.md`); lines without a centre are summed under the constant key `UNASSIGNED` (the nil uuid; no foreign key on the summary's `CostCentreId`, journal lines keep `NULL`), so per-centre totals always tie to the account totals. `YearClose` entries skip the `Required` check, since they close `UNASSIGNED` balances with a `NULL` centre (`domains/accounting/year-end-closing.md`).
- Splitting one bill line across centres: percentages in basis points summing to 10,000, each part floored, the remainder on the last part (`backend/data/money.md`).
- P&L per centre reads the summary; a header centre shows the sum of its descendants by a materialised `Path` refreshed on move.
- Policy change on an account applies to postings after the change; old lines without a centre stay `Unassigned` and are listed for optional reclassification.
- Nightly check: `CostCentrePeriodBalances` summed per account and period equals `AccountPeriodBalances`; a difference alerts, never auto-fixes.

### Advanced — adds

- `AllocationRules (Id, TenantId, SourceCostCentreId, AccountIds, Basis, ValidFrom, ValidTo)` and `AllocationTargets (RuleId, TargetCostCentreId, WeightBps)`; drivers (headcount, square metres, sales) are snapshotted on the run.
- `AllocationRuns (Id, TenantId, RuleId, PeriodId, Status, EntryId)` unique `(TenantId, RuleId, PeriodId) WHERE "Status" = 'Posted'`; a rerun reverses the posted run's entry first, then posts the new one.
- An allocation entry credits the source centre and debits the targets on the same account, dated the period's last day; it nets to zero per account, so the P&L total never changes.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Electricity bill line with no cost centre on a `Required` account | 422 `COST_CENTRE_REQUIRED` naming the line; bill not issued |
| Customer receivable line tagged with a branch centre on a `None` account | 422 `COST_CENTRE_NOT_ALLOWED` |
| Rent 30,000.00 split 33.33% / 33.33% / 33.34% | 9,999.00, 9,999.00 and 10,002.00; parts sum to 30,000.00 |
| Salary posted to Alexandria instead of Cairo last month (period closed) | Reclassification entry dated in the first open period; the closed month keeps its figures |
| Header centre "Delta region" chosen on a line | 422 `COST_CENTRE_NOT_POSTABLE`; pick a branch under it |
| Head-office cost allocated 60/40, then the keys change and the run is repeated | The posted run is reversed, the new run posted; one active run per rule and period |
| Old rows: two years of expenses posted before cost centres existed | Stay on `Unassigned`; per-centre P&L shows an explicit "Unassigned" column that keeps totals equal to the P&L |
| Data at 100×: P&L for 300 centres over 24 periods with 30M lines | Read from `CostCentrePeriodBalances` with an index `(TenantId, PeriodId, CostCentreId)`; raw lines only for drill-down with keyset pagination |
| A centre id from another tenant in a bill line, or a code of 500 characters | 422 `COST_CENTRE_NOT_POSTABLE` (same answer as unknown); code length bounded at the edge → 400 `VALIDATION_FAILED` |
| Twice / parallel: two allocation runs for the same rule and period | Partial unique index: one posts, the other gets 409 `ALLOCATION_RUN_EXISTS` |
| Twice / parallel: two postings hit the same account and centre summary row | Relative increments in sorted order; both add up, no deadlock |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TCcLine = { AccountId: string; CostCentreId: string | null }

export async function AssertCostCentres(Tx: TTx, TenantId: string, Lines: TCcLine[]) {
  const AccountIds = [...new Set(Lines.map((L) => L.AccountId))]
  const CentreIds = [...new Set(Lines.flatMap((L) => (L.CostCentreId ? [L.CostCentreId] : [])))]
  const Policies = new Map((await Tx.select({ Id: Accounts.Id, Policy: Accounts.CostCentrePolicy }).from(Accounts)
    .where(and(eq(Accounts.TenantId, TenantId), inArray(Accounts.Id, AccountIds)))).map((A) => [A.Id, A.Policy]))
  const Postable = new Set(CentreIds.length === 0 ? [] : (await Tx.select({ Id: CostCentres.Id }).from(CostCentres)
    .where(and(eq(CostCentres.TenantId, TenantId), inArray(CostCentres.Id, CentreIds), eq(CostCentres.IsPosting, true), eq(CostCentres.IsActive, true)))).map((C) => C.Id))
  Lines.forEach((L, Index) => {
    const Policy = Policies.get(L.AccountId)
    if (!L.CostCentreId && Policy === "Required") throw new AppError("COST_CENTRE_REQUIRED", 422, { Index })
    if (L.CostCentreId && Policy === "None") throw new AppError("COST_CENTRE_NOT_ALLOWED", 422, { Index })
    if (L.CostCentreId && !Postable.has(L.CostCentreId)) throw new AppError("COST_CENTRE_NOT_POSTABLE", 422, { Index })
  })
}
```

`AssertCostCentres` runs inside `PostDocument` (`domains/accounting/general-ledger.md`) next to `AssertPostable`, with two queries for any number of lines; unknown accounts are already rejected by `AssertPostable`. The per-centre summary upsert follows the same multi-row `ON CONFLICT … SET "DebitMinor" = "DebitMinor" + excluded."DebitMinor"` shape as `AccountPeriodBalances`, keyed with `UNASSIGNED` instead of `NULL`. `AssertCostCentres` skips the centre query when no line names a centre.

## Verify

- [ ] `[M]` An expense line without a centre fails through API, import and job paths.
- [ ] `[M]` Editing `CostCentreId` on a posted line fails for the app role.
- [ ] `[S]` For every account and period, per-centre totals including `Unassigned` equal the account total.
- [ ] `[S]` A reclassification moves the amount between centres and leaves the account total unchanged.
- [ ] `[A]` Running an allocation twice for one period leaves one posted run; the P&L total is unchanged by allocations.

## Pitfalls

- **One account per branch ("Rent – Cairo", "Rent – Giza")** → the chart explodes and consolidated rent needs a mapping → one account, a centre dimension.
- **`NULL` centre in the summary key** → `ON CONFLICT` never matches and rows duplicate → fixed `Unassigned` sentinel (or `NULLS NOT DISTINCT`).
- **Allocating by updating old lines' centres** → closed months change → allocation entries.

## Related

`domains/accounting/chart-of-accounts.md` · `domains/accounting/general-ledger.md` · `domains/accounting/budgets.md` · `domains/accounting/journal-entries.md` · `backend/data/hierarchies-trees.md` · `backend/data/money.md`
