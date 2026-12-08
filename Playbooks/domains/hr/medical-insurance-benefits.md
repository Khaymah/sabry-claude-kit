# Medical insurance and benefits

- **Situation:** private group medical insurance for employees, tiers or classes by grade, adding a spouse or a newborn, the employee's share deducted from salary, the insurer's monthly member list, plan renewal with new premiums, leaving mid-month, other benefits (life insurance, transport, mobile), "التأمين الطبي", "اضافة ابني على التأمين", "قسط التأمين اتخصم غلط".
- **Skip when:** the insurer bills one lump sum and the company deducts nothing and tracks no members; or the topic is the state social insurance (`domains/hr/social-insurance-egypt.md`) or medical claims handled by a clinic (`domains/healthcare/insurance-claims.md`).
- **Decision:** a benefit is a versioned `BenefitPlans` row (provider, tier, premium per member type and period, employer and employee shares in basis points, effective range) and coverage is effective-dated `BenefitEnrollments` per employment and per covered person (employee or dependent); payroll reads enrollments as of each day of the period and writes the employee's share as a deduction line and the employer's cost as an `EmployerContribution` line, both with `PayItems` flags for tax and insurance confirmed by the owner's accountant; any change dated into a locked period is a `PayrollAdjustments` row per month and pay item (`domains/hr/payroll-runs.md`, `SourceType = 'BenefitEnrollment'`). Statutory health contributions (the Universal Health Insurance Law, No. 2 of 2018, where rolled out) are a separate dated rule table entered by the accountant. Tier names, windows and codes are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One plan, employees only, a fixed monthly employee share |
| Standard | Tiers by grade, dependents, pro-rated changes, insurer census export, renewals |
| Advanced | Several providers and benefit types, flexible benefit allowances, employee choice windows |

## Rules

### Minimum — always, never cut

- Premiums are integer minor units per member per month; shares are basis points that sum to 10,000; the member's cost and the employee share are each computed from the unrounded premium × days by integer math and rounded once (default half-up); the employer line is cost minus employee share, so the two always sum to the cost (`backend/data/money.md`).
- `BenefitEnrollments (TenantId, EmploymentId, PersonId, PlanId, BenefitType, MemberType, EffectiveFrom, EffectiveTo)` with `EXCLUDE USING gist ("TenantId" WITH =, "PersonId" WITH =, "BenefitType" WITH =, daterange("EffectiveFrom", "EffectiveTo") WITH &&)` (needs `btree_gist`): one plan of a type per person at a time; a violation is `409 PERIOD_OVERLAP`.
- Health data stays with the insurer: HR stores enrollment, member type, dates and the insurer's card number (encrypted, `security/personal-data.md`), never diagnoses or claims.
- Dependents (`BenefitDependents`: name, relation, birth date, national ID encrypted with its keyed hash) are visible to HR benefits staff and the employee only; line managers never see them. Another employee's or tenant's dependent id → `404`.
- Edge validation: relation from the policy's list, birth date not in the future, effective date within the plan's range and at most 90 days back unless HR has `Hr.BenefitsRetro`; names ≤ 120 chars → else `400 VALIDATION_FAILED`.
- A missing plan or premium row for the period fails that employee's payroll calculation with `409 BENEFIT_PLAN_MISSING` (default code), never a zero deduction.

### Standard — adds

- Tier by grade (or by the employee's choice where allowed) from a dated policy; a promotion that changes tier ends the old enrollment and starts the new one on the promotion date.
- Pro-rating follows the insurer's rule stored on the plan (`FullMonth`, `FromNextMonth`, `DailyProRata`); the payroll line shows the member, days and rate.
- Life events (marriage, birth) are change requests with a document, accepted within the plan's window (default 30 days from the event); the enrollment starts from the event date when the insurer covers it, so the past days become an adjustment.
- Leaving: coverage ends on the date the plan's rule gives (last working date or end of month); the employee's outstanding share goes into the final settlement (`domains/hr/end-of-service.md`).
- Renewal is a new plan version from the renewal date; enrollments move by a batch job that closes old and opens new rows per person, never by editing premiums on the old plan.
- The monthly census to the insurer (additions, deletions, changes since the last export) is generated from enrollment rows as of a cut-off, stored privately and sent through the provider's channel; every export is audited.
- Statutory health contribution rows (rate, base, who pays, which governorates and from when) are separate from private plans and confirmed by the accountant; a payroll line per contribution.

### Advanced — adds

- Several benefit types (life, transport, mobile allowance) as plans of their own type; taxable benefits in kind valued per the accountant's rule.
- Choice windows: employees pick a tier once a year inside a window; a pick outside it → `409 BENEFIT_WINDOW_CLOSED`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Newborn added on 25 March, born on 5 March, plan uses daily pro-rata, March run open | Coverage from 5 March; the March run includes 27 days of the dependent's share |
| Same newborn added in May after March and April were locked | Enrollment from 5 March; March and April employee-share differences become two adjustment rows (`SourcePeriod` 1 March, 1 April, unique `(TenantId, EmployeeId, SourceType, SourceId, PayItemCode, SourcePeriod)`) consumed by May's run |
| Spouse requested 70 days after the marriage, window 30 days | `409 BENEFIT_WINDOW_CLOSED` unless HR records an override with the insurer's acceptance |
| Renewal on 1 January with new premiums | December payslips use the old version, January the new; no premium edited |
| Employee leaves on the 12th, plan covers to month end | Enrollment ends at month end; the share for the remaining days goes into the settlement per the plan rule |
| Premium of 1,000.00 EGP with 2,500 bps employee share for 3 members | Each member line 250.00; rounding per line, totals are sums of lines |
| Member premium 1,000.00, covered 27 of 31 days (daily pro-rata), 2,500 bps employee share | Cost 870.97, employee 217.74, employer 653.23 |
| Two enrollments for one person in the same plan type overlapping | `409 PERIOD_OVERLAP` from the exclusion constraint |
| Line manager calls the dependents endpoint for a team member | `404` |
| Data at 100×: 10,000 employees, 25,000 covered persons, monthly payroll | Enrollments for a chunk of 500 employments loaded with one `inArray` query and `daterange && period` on a gist index; plans loaded once per run; census built by one query per tenant |
| Twice / parallel: HR double-submits adding the same dependent | Unique `(TenantId, EmploymentId, NationalIdHash)` on dependents (a newborn without a national ID yet is deduped by the request's idempotency key) plus the exclusion on enrollment: one row, the second returns it |
| Twice / parallel: the renewal job runs twice | Closing and opening are conditional (`WHERE "PlanId" = $old AND "EffectiveTo" IS NULL`): one move per person |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TMemberDays = { PersonId: string; MemberType: string; Days: number; DaysInMonth: number }

export function BenefitLines(Plan: { MonthlyPremiumMinor: Record<string, bigint>; EmployeeShareBps: bigint; ProRata: "FullMonth" | "DailyProRata" }, Members: TMemberDays[]) {
  return Members.map((M) => {
    const Premium = Plan.MonthlyPremiumMinor[M.MemberType]
    if (Premium === undefined) throw new AppError("BENEFIT_PLAN_MISSING", 409, { MemberType: M.MemberType })
    const [Days, Of] = Plan.ProRata === "FullMonth" ? [1n, 1n] : [BigInt(M.Days), BigInt(M.DaysInMonth)]
    const Cost = (Premium * Days * 2n + Of) / (Of * 2n)
    const EmployeeShare = (Premium * Days * Plan.EmployeeShareBps * 2n + Of * 10_000n) / (Of * 20_000n)
    return [
      { PayItemCode: "MEDICAL_EMPLOYEE", Kind: "Deduction", PersonId: M.PersonId, Quantity: M.Days, AmountMinor: EmployeeShare },
      { PayItemCode: "MEDICAL_EMPLOYER", Kind: "EmployerContribution", PersonId: M.PersonId, Quantity: M.Days, AmountMinor: Cost - EmployeeShare },
    ]
  }).flat()
}
```

The employer line is the remainder, so the two lines always sum to the member's cost. Pay item codes are examples; the tenant's catalog decides them and their tax flags.

## Verify

- [ ] `[M]` Employee and employer lines sum to the member's cost for every member in a run (one SQL check).
- [ ] `[M]` A line manager session gets `404` on dependents and enrollments of a team member.
- [ ] `[S]` A dependent added into two locked months creates exactly two adjustments.
- [ ] `[S]` Running the renewal job twice leaves one open enrollment per person.
- [ ] `[A]` A tier pick outside the window is rejected.

## Pitfalls

- **Premium changed on the existing plan row** → past payslips no longer reproducible → new plan version.
- **Storing claims or diagnoses in HR** → health data exposed to HR staff → enrollment data only.
- **Employee share as a fixed amount on the employee** → renewals and dependents forgotten → computed from enrollments each run.

## Related

`domains/hr/payroll-runs.md` · `domains/hr/payslips.md` · `domains/hr/social-insurance-egypt.md` · `backend/data/effective-dating.md` · `security/personal-data.md` · `domains/hr/end-of-service.md`
