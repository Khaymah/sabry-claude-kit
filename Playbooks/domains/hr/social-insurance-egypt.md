# Social insurance (Egypt)

- **Situation:** التأمينات الاجتماعية, employee share and employer share, insurable wage (الاجر التاميني), its minimum and maximum, insurance number, the yearly change of the limits, "حصة صاحب العمل", "الحد الاقصى للاجر التاميني اتغير".
- **Skip when:** an outsourced payroll bureau computes and files contributions and we only display their figures.
- **Decision:** shares, the insurable-wage minimum and maximum, the wage basis and which pay items are insurable live in a `SocialInsuranceRules` table keyed by effective date, entered by the owner's accountant from the law in force (the Social Insurance and Pensions Law, No. 148 of 2019, whose executive regulations and yearly decisions set the limits; the accountant confirms the current values and their effective date), never as constants in code; each payslip stores the rule version, the insurable wage and both shares. Every number in this file is a placeholder for the configured value, not a legal fact. The accountant's rules and the project's existing codes win over every default here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | All employees insured on one rule; shares deducted on the payslip |
| Standard | Insurable flags per pay item, mid-month joiners and leavers, exempt employees, monthly contribution report |
| Advanced | Retroactive rule publication, several legal entities, filing export in the authority's format |

## Rules

### Minimum — always, never cut

- `SocialInsuranceRules (TenantId nullable, EffectiveFrom, EffectiveTo, EmployeeShareBps, EmployerShareBps, MinInsurableMinor, MaxInsurableMinor, WageBasis, RoundingRule, Source)`; a `TenantId` of null is the platform default a tenant row overrides. No overlapping ranges: exclusion constraint on `daterange("EffectiveFrom", "EffectiveTo")` with `COALESCE("TenantId", '00000000-0000-0000-0000-000000000000'::uuid) WITH =` (needs `btree_gist`), because a plain `"TenantId" WITH =` never compares two platform-default null rows.
- No literal share, cap or minimum anywhere in code or tests outside fixtures; `grep` for them is a review step.
- The rule used is the one effective for the payroll period; no row → the employee's calculation fails with `409 INSURANCE_RULE_MISSING` (default code), never a zero contribution.
- Insurable wage = clamp(sum of insurable items on the wage basis, Min, Max); shares = insurable wage × bps, integer math, rounded once by the rule's stated rounding (`backend/data/money.md`).
- The employee share is a `Deduction` line; the employer share is an `EmployerContribution` line (`domains/hr/payslips.md`); both store the rule id.
- National id and insurance number are personal data (`security/personal-data.md`): never in logs, URLs or error bodies.
- Platform rows (`TenantId` null) are written only by a platform-admin role; a tenant admin with `Payroll.InsuranceRules` writes only rows carrying their own `TenantId`, so no tenant can change another's payroll. Values are validated at the edge (bps 0–10,000, `Min <= Max`, amounts below 10^15 piasters).

### Standard — adds

- Insurable flags live on `PayItems` with effective dates, so making an allowance insurable from next year does not touch past payslips.
- `WageBasis` is a rule column, confirmed with the accountant: the month's actual insurable pay, or a wage fixed for the year from a reference month and held until the next reference date. The fixed variant stores `EmployeeInsurableWages (EmployeeId, Year, AmountMinor)`.
- Employee insurance status has its own effective-dated rows (`Insured`, `Exempt` with reason such as pension age or a foreign national not covered, `NotYetRegistered`), never a boolean overwritten in place.
- Joiners and leavers mid-month follow the rule's stated proration (full month, none, or by days), not a guess.
- A monthly contribution report per employee (insurable wage, both shares) is generated from locked payslips and its totals equal the payslip sums.

### Advanced — adds

- Late publication: when new limits are published after runs were locked, recompute affected months with the new rule and post the differences as payroll adjustments (`domains/hr/payroll-runs.md`).
- Per legal entity employer registration numbers and an export in the format the authority's portal accepts, generated from the report, never typed by hand.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Insurable pay above the configured maximum | Insurable wage = maximum; both shares on the maximum |
| Insurable pay below the configured minimum | Insurable wage = minimum, per the rule; the shortfall is not invented as pay |
| New year's limits entered as a new row from 1 January | December runs use the old row, January runs the new one; no deploy needed |
| Limits published in March, effective 1 January | January and February differences become adjustments in the next open run; locked payslips unchanged |
| No rule effective for the period | Employee calculation fails with a named error; run cannot be approved |
| Admin enters a rule overlapping an existing range | Rejected by the exclusion constraint |
| Employee hired on the 20th | Proration exactly as the rule's stated method |
| Employee past pension age, status `Exempt` from the 1st | No insurance lines from that date; earlier payslips untouched |
| A non-insurable bonus paid in the same month | Excluded from the insurable wage by its item flag |
| Tenant admin sends an UPDATE for a platform default rule or another tenant's rule id | `404`; the write's `WHERE` carries `"TenantId" = $own`, so null-tenant and foreign rows never match |
| Data at 100×: 10,000 employees in one run | `RuleForPeriod` called once per run (index `(TenantId, EffectiveFrom)`) and passed into the per-employee function: zero per-employee rule queries |
| Twice / parallel: the run recalculated twice | Same rule ids, same figures: the function is pure over snapshotted inputs |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function InsuranceShares(InsurablePayMinor: bigint, Rule: TInsuranceRule) {
  const Wage = InsurablePayMinor < Rule.MinInsurableMinor ? Rule.MinInsurableMinor
    : InsurablePayMinor > Rule.MaxInsurableMinor ? Rule.MaxInsurableMinor : InsurablePayMinor
  const Share = (Bps: bigint) => (Wage * Bps + 5_000n) / 10_000n
  return { RuleId: Rule.Id, InsurableWageMinor: Wage, EmployeeMinor: Share(Rule.EmployeeShareBps), EmployerMinor: Share(Rule.EmployerShareBps) }
}

export async function RuleForPeriod(TenantId: string, PeriodStart: string) {
  const Rows = await db.select().from(SocialInsuranceRules)
    .where(and(or(eq(SocialInsuranceRules.TenantId, TenantId), isNull(SocialInsuranceRules.TenantId)),
      lte(SocialInsuranceRules.EffectiveFrom, PeriodStart),
      or(isNull(SocialInsuranceRules.EffectiveTo), gt(SocialInsuranceRules.EffectiveTo, PeriodStart))))
    .orderBy(sql`${SocialInsuranceRules.TenantId} NULLS LAST`).limit(1)
  if (!Rows[0]) throw new AppError("INSURANCE_RULE_MISSING", 409, { PeriodStart })
  return Rows[0]
}
```

Half-up is the placeholder rounding; `Rule.RoundingRule` selects the accountant's rule in a real implementation.

## Verify

- [ ] `[M]` No numeric literal for a share, minimum or maximum outside seed data and fixtures.
- [ ] `[M]` Pay above the maximum and below the minimum produce clamped insurable wages in tests with fixture rules.
- [ ] `[S]` Adding a new rule row changes January's result without any code change; December is unchanged.
- [ ] `[S]` The monthly contribution report totals equal the sum of insurance lines on locked payslips.
- [ ] `[A]` A late-published rule produces adjustments only.

## Pitfalls

- **Rates and caps as constants** → wrong payroll every January until a deploy → rule rows with effective dates.
- **Copying numbers from a blog post** → outdated limits → the accountant enters them, `Source` records where from.
- **Employer share inside net pay** → employee underpaid → separate line kind.
- **Overwriting an employee's insured flag** → past months recompute wrongly → effective-dated status rows.

## Related

`domains/hr/payroll-runs.md` · `domains/hr/payslips.md` · `domains/hr/income-tax-egypt.md` · `backend/data/money.md` · `security/personal-data.md`
