# Salary structures and grades

- **Situation:** basic salary and allowances per employee, grades and salary bands (min / mid / max), raises and promotions from a date, yearly increment (العلاوة الدورية), minimum wage, a raise dated in a month already paid, "مين يقدر يشوف المرتبات", "الزيادة تتطبق من اول الشهر اللي فات".
- **Skip when:** salaries are owned by an external payroll system and we only import payslips (`domains/hr/payroll-runs.md`, Skip when).
- **Decision:** an employee's recurring pay is a set of effective-dated `CompensationItems` rows (one per pay item code from the `PayItems` catalog, half-open `[EffectiveFrom, EffectiveTo)`, non-overlapping by an exclusion constraint), changed only by an approved `CompensationChanges` request that closes the covering row and inserts the new one in one transaction; payroll reads each item as of every day of the period, and a change dated inside a locked period becomes one `PayrollAdjustments` row per affected month and pay item (the gross difference that month, pro-rated by the run's method), never an edit of a locked payslip. Grade bands, the minimum wage and the yearly increment are dated rows confirmed by the owner's HR, accountant or lawyer. Names, codes and the approval chain are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A basic salary and a few fixed allowances per employee; raises entered by HR |
| Standard | Grades and bands, approved changes, mid-month raises, retro pay, minimum-wage check, salary visibility rules |
| Advanced | Steps inside grades, mass yearly increments, budgets and comp-ratio reports, several currencies or legal entities |

## Rules

### Minimum — always, never cut

- No salary column on `Employees`. `CompensationItems (TenantId, EmploymentId, PayItemCode, AmountMinor bigint, Currency, EffectiveFrom date, EffectiveTo date NULL, ChangeId)`; `PayItemCode` references `PayItems` (kind `Earning`, taxable and insurable flags, `domains/hr/payslips.md`).
- `EXCLUDE USING gist ("TenantId" WITH =, "EmploymentId" WITH =, "PayItemCode" WITH =, daterange("EffectiveFrom", "EffectiveTo") WITH &&)` (needs `btree_gist`); a violation is `409 PERIOD_OVERLAP` (`backend/data/effective-dating.md`).
- A change locks the `Employments` row `FOR UPDATE`, closes the covering item at the new `EffectiveFrom` and inserts the new row in the same transaction; only a row's `EffectiveTo` is ever set, its amount and start never change. A change whose item already has a row starting on the same date → `409 PERIOD_OVERLAP`. A scheduled row no run has covered yet is removed only by cancelling the change that created it (`Applied → Cancelled`: its rows deleted, the previous row's `EffectiveTo` restored, audited); then the new change applies.
- Edge validation: amount a positive integer in minor units of at most 15 digits (`backend/data/money.md`); at most 20 items per change; `EffectiveFrom` not before `HireDate`, not after `LastWorkingDate`, at most 366 days back or ahead; reason ≤ 500 chars. Bad input → `400 VALIDATION_FAILED` with `Details`.
- Salary amounts are returned only to callers with `Payroll.ViewSalaries` within their scope (`backend/auth/scoped-access.md`) and to the employee for themselves; every other response omits the fields (not `null`, absent). Employee lists, org chart and search never carry amounts.
- Tenant filter and scope in every query, UPDATE and DELETE; another tenant's or out-of-scope `EmploymentId` → `404`. Every change and every salary export is in the audit log (`backend/data/audit-log.md`).

### Standard — adds

- `SalaryGrades (TenantId, Code, MinMinor, MidMinor, MaxMinor, Currency, EffectiveFrom, EffectiveTo)` with the same exclusion per `Code`; an employment's grade is itself an effective-dated row.
- `CompensationChanges (TenantId, EmploymentId, Kind, Items, EffectiveFrom, Reason, Status, RequestedBy)` go through `backend/workflows/approvals.md`; the requester never approves; applying the approved change is a guarded `Approved → Applied` update, so a double click applies once.
- A basic salary outside the grade band on its effective date is `409 SALARY_OUT_OF_BAND` unless a second approver records an override reason.
- The minimum wage is a dated `LabourRules` row (`RuleKey = 'MinimumWageMonthlyMinor'`, `domains/hr/working-hours-labour-law-egypt.md`); which pay items count toward it and which employers it covers are the accountant's call. A total below it on any day of a change is `409 SALARY_BELOW_MINIMUM`, and the payroll run re-checks it per period.
- Payroll splits each item at its `EffectiveFrom` inside the period: a raise on the 10th gives two basic-salary lines with their own date ranges and pro-rata quantities (`domains/hr/payslips.md`).
- A change effective in a locked period creates one `PayrollAdjustments` row (`domains/hr/payroll-runs.md`) per affected month and pay item: `Amount` = what that month's locked payslip would have paid with the new item minus what it paid, pro-rated by the run's stated method, signed (a cut is negative); `SourceType = 'CompensationChange'`, `SourceId` = the change id, `SourcePeriod` = that month's first day (NOT NULL). Unique `(TenantId, EmployeeId, SourceType, SourceId, PayItemCode, SourcePeriod)` stops a retry from creating it twice. Tax and insurance on the difference are computed by the consuming run under the rule the accountant states for retro pay (`domains/hr/income-tax-egypt.md`, `domains/hr/social-insurance-egypt.md`), never guessed here.
- The yearly increment (percentage, base items, eligibility after months of service) is a dated policy row confirmed by the owner's lawyer; the labour law in force may set rules here (Law 14 of 2025 as of the 2025 review, a dated `LabourRules` row to confirm), so never a constant.

### Advanced — adds

- Mass increment: a batch job that creates one `CompensationChanges` per employment, unique `(TenantId, BatchId, EmploymentId)`, approved as one batch with a per-employee preview; rounding of each new amount follows one stated rule (default half-up to the pound when the owner asks for round salaries).
- Grade steps, compa-ratio (`salary ÷ band mid`) and budget reports read the item valid on the report date, never today's.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Basic 10,000 → 12,000 EGP effective 10 March (open run, calendar-day method, half-up per line) | Two basic lines: 10,000 × 9/31 = 2,903.23 and 12,000 × 22/31 = 8,516.13; basic total 11,419.36 |
| Basic 10,000 → 12,000 approved in April, effective 1 January; January–March locked, employed all three months | Three adjustment rows of +2,000.00 on the basic item, `SourcePeriod` 1 Jan, 1 Feb, 1 Mar; April's open run is recalculated at 12,000; locked payslips unchanged |
| Second change for the same item with the same `EffectiveFrom` as an existing row | `409 PERIOD_OVERLAP`; the existing row's amount is never edited in place; a not-yet-covered scheduled change is cancelled first |
| New basic salary above the grade max | `409 SALARY_OUT_OF_BAND`; accepted only with a second approver's override reason |
| Total pay under the minimum-wage row effective on the change date | `409 SALARY_BELOW_MINIMUM` |
| Next year's band row lowers the max below some current salaries | Existing salaries untouched; an out-of-band report lists them |
| A line manager opens an employee profile | `200` without any amount fields; with `Payroll.ViewSalaries` in scope the amounts appear |
| HR user of branch A requests the compensation of an employment in branch B, or another tenant | `404`; scope and `TenantId` are in the `WHERE` |
| Amount `"12000.555"` EGP or `"1e9"` | `400 VALIDATION_FAILED`, never rounded |
| Data at 100×: 10,000 employments × 8 items × 10 years ≈ 800,000 rows | Payroll loads items for a chunk of 500 employments with one query using `inArray` and `daterange && period` on a gist index `(TenantId, EmploymentId, daterange)`; no per-employee query |
| Twice / parallel: two HR users submit changes for the same item and date | The employment row lock serialises them; the second hits the exclusion and gets `409 PERIOD_OVERLAP` |
| Twice / parallel: "apply" clicked twice on one approved change | Guarded `Status = 'Approved'` update: one set of rows; the second gets `409 ALREADY_DECIDED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ApplyCompensationChange(TenantId: string, ChangeId: string, ActorId: string) {
  return db.transaction(async (Tx) => {
    const [Change] = await Tx.update(CompensationChanges).set({ Status: "Applied", AppliedBy: ActorId })
      .where(and(eq(CompensationChanges.Id, ChangeId), eq(CompensationChanges.TenantId, TenantId), eq(CompensationChanges.Status, "Approved")))
      .returning()
    if (!Change) throw new AppError("ALREADY_DECIDED", 409)
    await Tx.select({ Id: Employments.Id }).from(Employments)
      .where(and(eq(Employments.Id, Change.EmploymentId), eq(Employments.TenantId, TenantId))).for("update")
    const From = Change.EffectiveFrom
    for (const Item of Change.Items) {
      const Same = and(eq(CompensationItems.TenantId, TenantId), eq(CompensationItems.EmploymentId, Change.EmploymentId), eq(CompensationItems.PayItemCode, Item.PayItemCode))
      const [Next] = await Tx.select({ EffectiveFrom: CompensationItems.EffectiveFrom }).from(CompensationItems)
        .where(and(Same, gte(CompensationItems.EffectiveFrom, From))).orderBy(asc(CompensationItems.EffectiveFrom)).limit(1)
      if (Next?.EffectiveFrom === From) throw new AppError("PERIOD_OVERLAP", 409, { PayItemCode: Item.PayItemCode })
      const Covering = and(Same, lt(CompensationItems.EffectiveFrom, From), or(isNull(CompensationItems.EffectiveTo), gt(CompensationItems.EffectiveTo, From)))
      const [Old] = await Tx.select({ EffectiveTo: CompensationItems.EffectiveTo }).from(CompensationItems).where(Covering)
      if (Old) await Tx.update(CompensationItems).set({ EffectiveTo: From }).where(Covering)
      await Tx.insert(CompensationItems).values({ TenantId, EmploymentId: Change.EmploymentId, PayItemCode: Item.PayItemCode,
        AmountMinor: BigInt(Item.AmountMinor), Currency: Item.Currency, EffectiveFrom: From, EffectiveTo: Old?.EffectiveTo ?? Next?.EffectiveFrom ?? null, ChangeId })
    }
    await Enqueue(Tx, TenantId, "CompensationRetro", { ChangeId }, `Retro:${ChangeId}`)
    return Change
  })
}
```

`CompensationRetro` marks open runs that cover the effective date `Stale` and writes the per-month adjustments for locked ones with `ON CONFLICT DO NOTHING` on the unique source key. The new row ends where the covering row ended, or where the next scheduled row starts, so a change between two scheduled rows keeps the schedule intact; `Items` is at most 20, so the loop is bounded. Dates are `date` columns in string mode (`YYYY-MM-DD`), so `===` and the comparisons are exact.

## Verify

- [ ] `[M]` Two overlapping items for one employment and pay item fail at the database.
- [ ] `[M]` An employee list response for a user without `Payroll.ViewSalaries` contains no amount field (test on the JSON keys).
- [ ] `[S]` A raise dated into two locked months produces exactly two adjustments, and re-running the job adds none.
- [ ] `[S]` A raise on the 10th produces two basic lines that sum to the stated pro-rata amounts.
- [ ] `[A]` A mass increment re-run with the same `BatchId` creates no new changes.

## Pitfalls

- **`Employees.Salary` overwritten on a raise** → past months and retro pay unreconstructable → effective-dated items.
- **Retro raise by editing locked payslips** → bank paid one figure, records show another → per-month adjustments.
- **Salary hidden only in the UI** → amounts in the JSON for every manager → fields omitted on the server by permission.

## Related

`domains/hr/payroll-runs.md` · `domains/hr/payslips.md` · `backend/data/effective-dating.md` · `backend/workflows/approvals.md` · `domains/hr/working-hours-labour-law-egypt.md` · `security/personal-data.md`
