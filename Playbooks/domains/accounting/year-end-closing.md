# Year-end closing

- **Situation:** "قفل السنة المالية", "قيد الاقفال", transferring the year's profit or loss to retained earnings, year-end adjustments (provisions, income tax, stock count), audit adjustments after the year is closed, profit distribution and legal reserve, "the new year opened with last year's sales in it".
- **Skip when:** the books live in the external accounting system. The monthly lock mechanics (period rows, share locks, reopen order) are `domains/accounting/period-close.md`; this file adds what the last period of a year needs.
- **Decision:** a year is closed by a `YearCloseRuns` row (one `Posted` per fiscal year) that posts one closing entry dated the year's last day, built from the period summaries, moving every Income and Expense balance (per account and cost centre) to the retained-earnings mapping; balance-sheet accounts carry forward by date queries with no opening entry in the new year, a reopen reverses the run's entry before anything changes, and profit distribution is a separate entry dated the general assembly's approval. The adjustment checklist, the reserve and tax rules the owner's accountant confirms win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One company, closing entry to retained earnings, next year's periods ready |
| Standard | Year-end checklist, income tax provision, audit adjustments by reopen, distribution entry |
| Advanced | Final (audited) lock with two approvers, several companies, deferred tax |

## Rules

### Minimum — always, never cut

- `YearCloseRuns (Id, TenantId, FiscalYear, Status, EntryId, CreatedBy, CreatedAt)` with unique `(TenantId, FiscalYear) WHERE "Status" = 'Posted'`; the closing entry is `SourceType = 'YearClose'`, `SourceId` = the run id, so a close after a reopen gets a new run and never collides with the ledger's unique source key (`domains/accounting/general-ledger.md`).
- The closing entry is built from `AccountPeriodBalances` (and per-centre summaries) of the year's periods: one line per Income or Expense account and cost centre with a non-zero balance, the opposite side, plus one line to `RetainedEarnings` for the net; zero-balance accounts are skipped.
- Close only when every other period of the year is closed and the last period passes `CloseChecks` (`domains/accounting/period-close.md`); otherwise 409 `PERIOD_CLOSE_BLOCKED` with the list.
- The next fiscal year's periods exist before the close (422 `PERIOD_MISSING` for the first January posting otherwise); numbering restarts per year through `NextNumber(…, Year)` (`backend/data/ids-and-numbers.md`).
- No opening entry is created for the new year: balance-sheet balances are the sum of all earlier lines; an "opening balances" entry on 1 January doubles every balance.
- P&L reports exclude `YearClose` entries; the balance sheet shows current-year profit until the run exists (`domains/accounting/trial-balance-reports.md`). The cost-centre `Required` check skips `YearClose` entries: a balance summed under the `Unassigned` key is closed with a `NULL` centre on the line.
- A reopen of the last period first reverses the run's entry and marks the run `Reversed`, in the same transaction; the reversal keeps `SourceType = 'YearClose'` (`Purpose = 'Reverse'`) and is dated the year's last day, so every report that excludes `YearClose` lines excludes the pair, and the next year's January is untouched.

### Standard — adds

- Year-end checklist before the close, each item a stored check, not a reminder: depreciation and amortisation posted for every period; accruals and prepayments reviewed (`domains/accounting/prepayments-accruals.md`); FX revaluation posted (`domains/accounting/fx-revaluation.md`); stock count adjustments posted (`domains/inventory/stock-counts.md`); bank reconciled to 31 December; doubtful debts provision posted from aging (policy from the accountant); end-of-service and leave provisions (`domains/hr/end-of-service.md`); December VAT return prepared (`domains/accounting/vat-return-filing-egypt.md`).
- Income tax provision: debit income tax expense, credit income tax payable, posted before the closing entry; the rate is a dated row confirmed by the accountant (`IncomeTaxRates` with `EffectiveFrom`; 22.5% for Egyptian companies at the time of writing, to confirm with the owner's accountant).
- Audit adjustments: the auditor's entries are posted after a reopen of the last period (the run is reversed, then re-closed), or, when the owner enables soft close, while sales and purchases are locked and the GL stays open (`GlLockedUntil`, `domains/accounting/period-close.md`).
- Profit distribution after the general assembly: an entry dated the approval date moves retained earnings to legal reserve, dividends payable and employees' profit share; legal reserve and employee share percentages are dated rows to confirm with the accountant (Egyptian company law values at the time of writing: 5% of net profit to the legal reserve until it reaches 50% of issued capital; employees' share per the company's law and articles).

### Advanced — adds

- Final close after the audit: `FiscalYears.FinalisedAt`; reopening a finalised year needs an admin, a second approver and a reason (`backend/auth/step-up-auth.md`).
- Several companies close independently; consolidation reads each company's runs (`domains/accounting/consolidation.md`).
- Deferred tax on temporary differences, per the accountant's computation.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Year with a net loss of 300,000.00 | Closing entry debits `RetainedEarnings` 300,000.00; Income and Expense accounts are zero after it |
| Sales returns account with a debit balance | Its closing line is a credit; the rule is per balance, not per account type |
| Close requested with a December draft entry | 409 `PERIOD_CLOSE_BLOCKED` listing the draft |
| Auditor posts an adjustment in March of the next year | Reopen December: the run's entry is reversed, the adjustment posted dated 31 December, close again creates run 2 |
| Next year's periods were never generated | 422 `PERIOD_MISSING` on the first January posting; the close checklist lists it before closing |
| Somebody posts an "opening balances" entry on 1 January | Balance sheet doubles; a check flags any `Opening` entry after go-live year and the entry is reversed |
| Old rows: years closed in the old system before go-live | No runs exist for them; their profit is already inside the imported retained earnings (`domains/accounting/opening-balances-migration.md`) |
| Data at 100×: 6,000 P&L accounts × 300 cost centres | Built with one grouped query over the per-centre summaries; one system entry with all non-zero lines (system entries are not bound by the manual 500-line limit) |
| Close or reopen call with another tenant's year or run id | 404 `YEAR_CLOSE_NOT_FOUND`; nothing locked, nothing posted |
| Twice / parallel: two admins click "close year" | Last period row locked `FOR UPDATE` plus the partial unique index: one run posts, the other gets 409 `YEAR_ALREADY_CLOSED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function CloseYear(Tx: TTx, TenantId: string, Year: { FiscalYear: number; Start: string; End: string; LastPeriodId: string; Version: number }, UserId: string) {
  const [Last] = await Tx.select({ Status: FiscalPeriods.Status }).from(FiscalPeriods)
    .where(and(eq(FiscalPeriods.TenantId, TenantId), eq(FiscalPeriods.Id, Year.LastPeriodId))).for("update")
  if (!Last) throw new AppError("YEAR_CLOSE_NOT_FOUND", 404)
  if (Last.Status !== "Open") throw new AppError("YEAR_ALREADY_CLOSED", 409)
  const Rows = await Tx.execute<{ AccountId: string; CostCentreId: string; NetMinor: string }>(sql`
    SELECT B."AccountId", B."CostCentreId", SUM(B."DebitMinor" - B."CreditMinor")::text AS "NetMinor"
    FROM "CostCentrePeriodBalances" B
    JOIN "Accounts" A ON A."TenantId" = B."TenantId" AND A."Id" = B."AccountId" AND A."Type" IN ('Income', 'Expense')
    JOIN "FiscalPeriods" P ON P."TenantId" = B."TenantId" AND P."Id" = B."PeriodId" AND P."StartDate" >= ${Year.Start}::date AND P."EndDate" <= ${Year.End}::date
    WHERE B."TenantId" = ${TenantId}
    GROUP BY 1, 2 HAVING SUM(B."DebitMinor" - B."CreditMinor") <> 0`)
  const M = await MappedAccounts(Tx, TenantId, ["RetainedEarnings"])
  const Lines = Rows.map((R) => {
    const Net = BigInt(R.NetMinor)
    return { AccountId: R.AccountId, CostCentreId: R.CostCentreId === UNASSIGNED ? null : R.CostCentreId, DebitMinor: Net < 0n ? -Net : 0n, CreditMinor: Net > 0n ? Net : 0n }
  })
  const Profit = Rows.reduce((S, R) => S - BigInt(R.NetMinor), 0n)
  if (Profit !== 0n) Lines.push({ AccountId: M.RetainedEarnings, CostCentreId: null, DebitMinor: Profit < 0n ? -Profit : 0n, CreditMinor: Profit > 0n ? Profit : 0n })
  const [Run] = await Tx.insert(YearCloseRuns).values({ TenantId, FiscalYear: Year.FiscalYear, Status: "Posted", CreatedBy: UserId }).returning({ Id: YearCloseRuns.Id })
  if (Lines.length > 0) {
    const { EntryId } = await PostDocument(Tx, TenantId, { Type: "YearClose", Id: Run.Id, Purpose: "Close", Date: Year.End }, Lines)
    await Tx.update(YearCloseRuns).set({ EntryId }).where(and(eq(YearCloseRuns.TenantId, TenantId), eq(YearCloseRuns.Id, Run.Id)))
  }
  await ClosePeriod(Tx, TenantId, Year.LastPeriodId, Year.Version, UserId)
  return Run.Id
}
```

The last period is locked `FOR UPDATE` first, so no other posting can interleave between the balance query and the close; `PostDocument`'s own `FOR SHARE` on that row does not conflict with a lock the same transaction holds. `ClosePeriod` (`domains/accounting/period-close.md`) then runs `CloseChecks` and flips the period; a failed check rolls back the closing entry too. A unique violation on the run insert (`PgCode(Err) === "23505"`, `backend/data/advisory-locks.md`) maps to 409 `YEAR_ALREADY_CLOSED`. Without cost centres the same query reads `AccountPeriodBalances`; `UNASSIGNED` is the summary key for lines with no centre (`domains/accounting/cost-centres.md`). `MappedAccounts` reads `AccountMappings` for the roles with the tenant filter and throws 422 `ACCOUNT_MAPPING_MISSING`. `Year` is loaded by the server from the tenant's `FiscalPeriods`, never taken from the request.

## Verify

- [ ] `[M]` After the close, every Income and Expense account has a zero balance at the year end and the balance sheet still balances.
- [ ] `[M]` The first January balance sheet equals the 31 December one, with no entry dated 1 January.
- [ ] `[S]` Reopen → adjust → close leaves exactly one `Posted` run and retained earnings equal to the adjusted profit.
- [ ] `[S]` The income tax provision exists before the closing entry; the close is blocked without it when the checklist requires it.
- [ ] `[A]` Reopening a finalised year by one person fails.

## Pitfalls

- **Opening entries for the new year** → every balance doubled → balances carry forward by date.
- **Closing entry built from documents or cached totals** → retained earnings differ from the P&L → from the period summaries.
- **Editing last year's closing entry after an adjustment** → audit trail broken → reverse the run, close again.

## Related

`domains/accounting/period-close.md` · `domains/accounting/trial-balance-reports.md` · `domains/accounting/prepayments-accruals.md` · `domains/accounting/fx-revaluation.md` · `domains/accounting/vat-return-filing-egypt.md` · `domains/accounting/consolidation.md`
