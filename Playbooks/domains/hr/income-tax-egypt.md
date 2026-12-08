# Salary income tax (Egypt)

- **Situation:** ضريبة كسب العمل, payroll tax, tax brackets (الشرائح), personal exemption, a new tax law or bracket change mid-year, bonus month tax, year-end tax settlement, "الضريبة طالعة غلط".
- **Skip when:** an outsourced payroll bureau computes withholding and we only store their figures.
- **Decision:** brackets, the personal exemption, rounding of the taxable base and the monthly method live in versioned `TaxTables` with `TaxBrackets` rows, selected by the pay date's effective range and entered by the owner's accountant from the law in force (the Income Tax Law, No. 91 of 2005, and its amendments; the accountant confirms which version applies), never as constants; tax is computed on annualised taxable income with integer arithmetic and each payslip stores the table version and the taxable base. Every figure in this file is a placeholder for configured values, not a legal fact. The accountant's method and rounding, and the project's existing codes, win over every default here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Fixed monthly salaries; annualise × 12 and divide by 12 |
| Standard | Variable pay, mid-year table change, exempt items, insurance share deducted before tax |
| Advanced | Cumulative year-to-date method, year-end settlement, several employers' income, tax reports export |

## Rules

### Minimum — always, never cut

- `TaxTables (Id, EffectiveFrom, EffectiveTo, PersonalExemptionMinor, TaxableRoundingMinor, Method, Source)` with no overlapping ranges (`EXCLUDE USING gist (daterange("EffectiveFrom", "EffectiveTo") WITH &&)`; tables kept per tenant add `"TenantId" WITH =`, which needs `CREATE EXTENSION btree_gist`); `TaxTiers (TableId, MinAnnualMinor, MaxAnnualMinor)` and `TaxBrackets (TierId, FromMinor, ToMinor, RateBps)`.
- Tiers exist because amendments since 2020 have taken the lower brackets away from taxpayers above income thresholds (the accountant confirms the current thresholds and which brackets each tier loses); the tier is chosen by total annual taxable income, then its brackets apply. A table with one tier is the simple case.
- Ranges are half-open `[From, To)` everywhere, with one test exactly at each boundary; the top bracket has `ToMinor` null.
- Taxable annual income = annualised taxable pay items − the employee's social insurance share (`domains/hr/social-insurance-egypt.md`) − personal exemption − other exempt items flagged on `PayItems`; never below zero.
- Taxable-base rounding (for example down to a whole unit) is a table column applied once before brackets; bracket tax is integer math in basis points, summed, then divided by 12 and rounded once by the stated rule (`backend/data/money.md`).
- No table effective for the pay date → `409 TAX_TABLE_MISSING` (default code), never zero tax.
- No literal bracket, rate or exemption in code; a `grep` for them is part of review.
- Only a server-checked `Payroll.TaxTables` permission writes tables, tiers and brackets; every change is audited; amounts are validated at the edge (non-negative, below 10^15 piasters, `RateBps` 0–10,000) and brackets are loaded ordered by `FromMinor`.

### Standard — adds

- The table effective on the period's pay date is used; a table change in July means January–June stay as calculated, July onward use the new table.
- Variable items (overtime, bonus) are taxed by the table's stated method: annualise the regular pay, then tax the month's extra as the difference between annual tax with and without it. The method is a column, not an `if` scattered in code.
- Other statutory payroll deductions that behave like tax (for example a fund contribution the law adds) are separate configurable rule tables, not bolted onto brackets.
- The payslip line stores `TaxTableId`, `TierId`, annual taxable base and monthly tax, so any line can be re-derived for an audit.

### Advanced — adds

- Cumulative method: each month recompute annual tax on year-to-date taxable pay projected to year end, minus tax already withheld this year; the difference is this month's tax.
- Year-end settlement: compare the year's withholding with tax on actual annual income and post the difference as an adjustment in the last run or the first of the next year, as the accountant states.
- Mid-year joiners: annualise from the hire month by the stated rule; prior-employer income is entered as a separate year-to-date input when the employee provides it.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Annual taxable income exactly equal to a bracket's `ToMinor` | Fully taxed by the brackets below it; the next bracket contributes zero under half-open ranges; a fixture test pins it |
| Income just above a tier threshold | The whole income uses that tier's brackets; a test shows the jump between the two sides of the threshold |
| New table published effective 1 July | June payslips unchanged; July uses the new version; tables are rows, no deploy |
| No table covers the pay date | Named error, the run cannot be approved |
| Two tables with overlapping ranges entered by an admin | Rejected by the exclusion constraint |
| Insurance share exceeds a tiny salary's taxable pay | Taxable base 0, tax 0, never negative |
| Large annual bonus in December | Taxed by the configured variable-pay method, not by annualising December × 12 |
| Old payslip reopened for an audit after the table changed | Recomputed from the stored `TaxTableId`, giving the stored figure |
| Executive salary of hundreds of millions of piasters annualised | `bigint` throughout; no `Number()` on intermediate products |
| A payroll clerk without `Payroll.TaxTables` posts a bracket, or sends a `TableId` of another tenant | 403 for the missing permission; the foreign id → 404; no row changes |
| Data at 100×: 10,000 employees in one run | The effective table with tiers and brackets loaded once per run (one query) and passed into the pure tax function: 10,000 in-memory calls, zero per-employee queries |
| Twice / parallel: the run recalculated twice | Same table ids, same tax: deterministic over snapshotted inputs |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function AnnualTax(AnnualTaxableMinor: bigint, Table: TTaxTable) {
  const Base = Table.TaxableRoundingMinor > 0n ? (AnnualTaxableMinor / Table.TaxableRoundingMinor) * Table.TaxableRoundingMinor : AnnualTaxableMinor
  if (Base <= 0n) return { TierId: null, TaxMinor: 0n }
  const Tier = Table.Tiers.find((T) => Base >= T.MinAnnualMinor && (T.MaxAnnualMinor === null || Base < T.MaxAnnualMinor))
  if (!Tier) throw new AppError("TAX_TIER_MISSING", 409, { TableId: Table.Id })
  let Tax = 0n
  for (const B of Tier.Brackets) {
    if (Base <= B.FromMinor) break
    const Top = B.ToMinor === null || Base < B.ToMinor ? Base : B.ToMinor
    Tax += ((Top - B.FromMinor) * B.RateBps) / 10_000n
  }
  return { TierId: Tier.Id, TaxMinor: Tax }
}

export const MonthlyTax = (AnnualTaxMinor: bigint) => (AnnualTaxMinor + 6n) / 12n
```

Bracket parts are floored and the monthly figure rounded half-up as placeholders; the accountant's rounding rule replaces both.

## Verify

- [ ] `[M]` No numeric literal for a bracket, rate or exemption outside seed data and fixtures.
- [ ] `[M]` Fixture table tests at every bracket boundary and both sides of a tier threshold.
- [ ] `[S]` A table effective 1 July changes July and not June, with no code change.
- [ ] `[S]` Every tax line stores its table and tier ids.
- [ ] `[A]` The cumulative method over a year equals the annual tax on the year's actual income within one piaster per month of rounding.

## Pitfalls

- **Brackets in a constants file** → wrong tax from the day the law changes → table rows with effective dates.
- **Inclusive upper bounds on both sides** → income on a boundary taxed twice or not at all → half-open ranges.
- **Ignoring tiers** → high earners under-taxed → tier selection before brackets.
- **Annualising a bonus month × 12** → absurd withholding → configured variable-pay method.

## Related

`domains/hr/social-insurance-egypt.md` · `domains/hr/payroll-runs.md` · `domains/hr/payslips.md` · `backend/data/money.md`
