# Budgets and budget vs actual

- **Situation:** "الموازنة التقديرية", yearly budget per account and month, budget per cost centre or branch, budget vs actual and variance, revising the budget mid-year, "we spent more than the budget", blocking a purchase order that exceeds the remaining budget.
- **Skip when:** the owner only wants a target number on a dashboard (`domains/crm/sales-targets.md`, `backend/reporting/dashboards-kpis.md`), or budgeting lives in the accountant's spreadsheet and nobody compares it inside the app.
- **Decision:** a budget is a versioned header plus amounts per `(account, fiscal period, optional cost centre)` in integer minor units; an approved version is immutable, a revision is a new version that supersedes it in one transaction, and actuals are always read from posted ledger balances, never copied into the budget. A budget never posts to the ledger. Scenario names, spreading rule, variance sign display and the hard/soft overrun policy the owner or accountant states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One yearly budget per Income/Expense account, budget vs actual by month |
| Standard | Versions and approval, cost-centre budgets, spreading by weights, variance report |
| Advanced | Commitment control: purchase orders reserve budget, hard or soft blocking on overrun |

## Rules

### Minimum — always, never cut

- `Budgets (Id, TenantId, FiscalYear, Scenario, Version, Status, PreparedBy, ApprovedBy, ApprovedAt, SupersedesId)` and `BudgetLines (Id, TenantId, BudgetId, AccountId, PeriodId, CostCentreId, AmountMinor bigint)` unique `("TenantId", "BudgetId", "AccountId", "PeriodId", "CostCentreId") NULLS NOT DISTINCT`.
- Lines reference `FiscalPeriods` (`domains/accounting/period-close.md`), so a fiscal year starting in July works without month arithmetic.
- Lines only on posting accounts (`IsPosting`, `domains/accounting/chart-of-accounts.md`); a header account → 422 `BUDGET_ACCOUNT_NOT_POSTING`. Header totals are summed from leaves.
- `AmountMinor` is the expected movement in the account's normal direction (expense = debit, income = credit), validated at the edge as an integer string within 15 digits; negative only where the owner enables it.
- Actual = posted movement from `AccountPeriodBalances` (`domains/accounting/general-ledger.md`) in the same normal direction, minus the lines of `YearClose` entries (`domains/accounting/year-end-closing.md`), which the summary also holds; drafts never count.
- Every read and write filters `TenantId`; a budget id from another tenant → 404.

### Standard — adds

- Statuses `Draft` → `Submitted` → `Approved` → `Superseded`; `UNIQUE ("TenantId", "FiscalYear", "Scenario") WHERE "Status" = 'Approved'`, so one approved version per scenario exists at a time.
- Editing an approved budget → 409 `BUDGET_APPROVED`; a revision copies it to `Draft` with `Version + 1`; approving the revision marks the old one `Superseded` in the same transaction.
- Approval through `backend/workflows/approvals.md`; the preparer cannot approve their own budget.
- Spreading an annual amount: equal parts with the remainder on the last period, or seasonality weights in basis points that sum to 10,000 (Ramadan, summer); integers only (`backend/data/money.md` allocation).
- Variance = actual − budget in minor units; percent in basis points, `null` when the budget is zero. "Favourable" is decided by the account `Type`: under budget is good for expense, over budget is good for income.
- Cost-centre budgets compare against `CostCentrePeriodBalances` (`domains/accounting/cost-centres.md`); a line with no cost centre compares against the account total.
- Import from Excel through `backend/files/idempotent-imports.md`: codes mapped to ids, all row errors listed, nothing applied while any row fails.

### Advanced — adds

- `BudgetControls (TenantId, BudgetId, AccountId, CostCentreId, BudgetMinor, ConsumedMinor, CommittedMinor)` per control key; an approved PO commits with one conditional update `WHERE "BudgetMinor" - "ConsumedMinor" - "CommittedMinor" >= $amount` (hard mode) → no row means 409 `BUDGET_EXCEEDED`; soft mode records the overrun and asks for a reason.
- Posting the bill moves the amount from committed to consumed in the posting transaction; cancelling the PO releases the commitment once (unique release per PO line).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Annual budget 100,000.00 spread equally over 12 periods | 11 periods of 8,333.33 and the last 8,333.37; the lines sum exactly to 100,000.00 |
| Seasonality weights that sum to 9,900 bps | 400 `VALIDATION_FAILED` with the sum; nothing saved |
| Budget line on header account `5100 Salaries` | 422 `BUDGET_ACCOUNT_NOT_POSTING` |
| Accountant edits March in the approved budget | 409 `BUDGET_APPROVED`; offer "create revision" |
| Expense posted in March, reversed in April | March actual includes it, April actual includes the reversal; March variance unchanged after April |
| Account opened in June with actuals but no budget line | Shown with budget 0, variance = actual, percent `null` |
| Fiscal year July–June; "Q1" report | Periods from `FiscalPeriods`; Q1 is July–September |
| December of a closed year (closing entry dated 31 December) | Actual excludes the `YearClose` lines; December shows its real income and expense, not zero |
| Old rows: budget kept in a spreadsheet for the running year | Imported as version 1 `Approved` with the import id audited; actuals already posted are not touched |
| Data at 100×: 2,000 accounts × 12 periods × 200 cost centres | Only non-zero lines stored; budget vs actual is one grouped query joining `BudgetLines (TenantId, BudgetId, PeriodId)` to the period summaries; no per-account loop |
| Amount `"1e9"`, 20 digits, or a budget id of another tenant | 400 `VALIDATION_FAILED` for the amount; the foreign id finds nothing → 404 `BUDGET_NOT_FOUND` |
| Twice / parallel: two managers approve two revisions of the same scenario | Partial unique index: one commits, the other gets 409 `BUDGET_ALREADY_APPROVED` |
| Twice / parallel: two POs commit the last 10,000.00 of a hard budget | The conditional update lets one through; the other gets 409 `BUDGET_EXCEEDED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function SpreadByWeights(TotalMinor: bigint, WeightsBps: bigint[]): bigint[] {
  if (WeightsBps.reduce((S, W) => S + W, 0n) !== 10_000n) throw new AppError("VALIDATION_FAILED", 400, { Field: "Weights" })
  const Parts = WeightsBps.map((W) => (TotalMinor * W) / 10_000n)
  Parts[Parts.length - 1] += TotalMinor - Parts.reduce((S, P) => S + P, 0n)
  return Parts
}

export async function ApproveBudget(Tx: TTx, TenantId: string, BudgetId: string, UserId: string) {
  const [B] = await Tx.select({ FiscalYear: Budgets.FiscalYear, Scenario: Budgets.Scenario, PreparedBy: Budgets.PreparedBy, SupersedesId: Budgets.SupersedesId, Status: Budgets.Status })
    .from(Budgets).where(and(eq(Budgets.TenantId, TenantId), eq(Budgets.Id, BudgetId))).for("update")
  if (!B) throw new AppError("BUDGET_NOT_FOUND", 404)
  if (B.Status !== "Submitted") throw new AppError("BUDGET_NOT_SUBMITTED", 409)
  if (B.PreparedBy === UserId) throw new AppError("SELF_APPROVAL_FORBIDDEN", 403)
  if (B.SupersedesId) await Tx.update(Budgets).set({ Status: "Superseded" })
    .where(and(eq(Budgets.TenantId, TenantId), eq(Budgets.Id, B.SupersedesId), eq(Budgets.Status, "Approved")))
  try {
    await Tx.update(Budgets).set({ Status: "Approved", ApprovedBy: UserId, ApprovedAt: new Date() })
      .where(and(eq(Budgets.TenantId, TenantId), eq(Budgets.Id, BudgetId)))
  } catch (E) {
    if (PgCode(E) === "23505") throw new AppError("BUDGET_ALREADY_APPROVED", 409)
    throw E
  }
  await WriteAudit(Tx, { TenantId, ActorId: UserId, Action: "BudgetApprove", EntityType: "Budget", EntityId: BudgetId, Changes: null })
}
```

```sql
WITH Budget AS (
  SELECT "AccountId", "PeriodId", SUM("AmountMinor") AS "BudgetMinor"
  FROM "BudgetLines" WHERE "TenantId" = $1 AND "BudgetId" = $2 GROUP BY 1, 2),
Closing AS (
  SELECT L."AccountId", P."Id" AS "PeriodId", SUM(L."DebitMinor" - L."CreditMinor") AS "NetMinor"
  FROM "JournalLines" L
  JOIN "JournalEntries" E ON E."TenantId" = L."TenantId" AND E."Id" = L."EntryId" AND E."Status" = 'Posted' AND E."SourceType" = 'YearClose'
  JOIN "FiscalPeriods" P ON P."TenantId" = E."TenantId" AND E."EntryDate" BETWEEN P."StartDate" AND P."EndDate"
  WHERE L."TenantId" = $1 AND P."Id" IN (SELECT "PeriodId" FROM Budget)
  GROUP BY 1, 2)
SELECT B."AccountId", B."PeriodId", B."BudgetMinor",
  CASE WHEN A."Type" IN ('Expense', 'Asset') THEN 1 ELSE -1 END
    * (COALESCE(P."DebitMinor" - P."CreditMinor", 0) - COALESCE(C."NetMinor", 0)) AS "ActualMinor"
FROM Budget B
JOIN "Accounts" A ON A."TenantId" = $1 AND A."Id" = B."AccountId"
LEFT JOIN "AccountPeriodBalances" P ON P."TenantId" = $1 AND P."AccountId" = B."AccountId" AND P."PeriodId" = B."PeriodId"
LEFT JOIN Closing C ON C."AccountId" = B."AccountId" AND C."PeriodId" = B."PeriodId";
```

`PgCode` is the SQLSTATE helper of `backend/data/advisory-locks.md` (reads `cause` first). The report also lists accounts with actuals and no budget line by a `UNION` over `AccountPeriodBalances` for the same periods. `PreparedBy` is set when the draft is created and never from the approve request. The second approver of a parallel pair waits on the old version's row lock, then hits the partial unique index; drizzle-orm 0.44+ puts the PostgreSQL code on `cause`, and the raw error (SQL and parameters) is never logged. The query was run on PostgreSQL 16: a December with a closing entry reports its real movement.

## Verify

- [ ] `[M]` Budget vs actual for a closed month equals the trial balance movement of each account.
- [ ] `[M]` A line on a header account is rejected by the service, not only the form.
- [ ] `[S]` Two parallel approvals of revisions leave exactly one `Approved` version.
- [ ] `[S]` Spread lines always sum to the annual amount, for every weight set in a property test.
- [ ] `[A]` 20 parallel PO commitments never exceed a hard budget.

## Pitfalls

- **Copying actuals into the budget table** → stale after a reversal or reopen → read actuals from the ledger at query time.
- **Overwriting the approved budget** → management reports change with no trace → versions.
- **Sign by debit/credit for every account** → income variance shows as bad when sales beat budget → normal direction by `Type`.

## Related

`domains/accounting/cost-centres.md` · `domains/accounting/general-ledger.md` · `domains/accounting/period-close.md` · `backend/workflows/approvals.md` · `backend/reporting/period-comparisons.md` · `backend/data/money.md`
