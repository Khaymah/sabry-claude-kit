# Daily-wage and part-time workers

- **Situation:** workers paid by the day (عمال باليوميه) or by the hour, seasonal labour on farms, sites, warehouses or events, part-time staff, weekly or daily pay, cash or wallet payment with a signature, a day rate that changes mid-week, a worker in two branches the same week, "اليوميه اتحسبت مرتين", "العامل اشتغل نص يوم".
- **Skip when:** the workers are supplied and paid by a labour contractor who invoices us (that is a supplier bill, `domains/accounting/accounts-payable.md`); freelancers paid per job (`domains/fintech/payouts.md`).
- **Decision:** daily and hourly workers are ordinary employments with `PayBasis` = `Daily` or `Hourly` on their contract and a rate in `CompensationItems` effective by date; their pay is approved quantities (attendance days, half days or timesheet minutes) × the rate effective on each work date, calculated by the same run model as monthly payroll (`domains/hr/payroll-runs.md`) in a pay group with its own frequency (weekly by default), with the same states, locks and adjustments; social insurance, tax, leave and holiday pay for them come from dated policy rows confirmed by the owner's accountant and lawyer, never assumed equal to monthly staff. Frequency, units and codes are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few daily workers, attendance by a supervisor's daily sheet, weekly cash pay |
| Standard | Seasonal crews, device or mobile attendance, rate changes, wallet or bank pay, insurance and tax per the accountant |
| Advanced | Several sites and cost centres, daily pay-outs, crews moved between projects, conversion reviews to regular contracts |

## Rules

### Minimum — always, never cut

- `PayBasis` is on the contract version (`domains/hr/contracts-probation.md`); the rate is a `CompensationItems` row (`DAILY_RATE` or `HOURLY_RATE`) effective by date (`domains/hr/salary-structures-grades.md`); the rate used is the one effective on the **work date**.
- Quantities are integers: days in half-day units, hours in minutes; only approved `AttendanceDays` (`domains/hr/attendance-shifts.md`) or approved timesheet minutes (`domains/hr/project-timesheets.md`) count, never a number typed into the payroll screen.
- Pay groups: `PayGroups (TenantId, Code, Frequency, PeriodAnchor)`; the run's unique key of `domains/hr/payroll-runs.md` gains `PayGroupId` (`(TenantId, PayGroupId, PeriodStart, RunType)`) and the period is the group's week or day instead of the calendar month; a worker belongs to one pay group at a time (effective-dated).
- Amount per line = quantity × rate, integer math, rounded once per line by the stated rule (default half-up, `backend/data/money.md`): daily `HalfDays × DayRateMinor ÷ 2`, hourly `Minutes × HourRateMinor ÷ 60`; a line per rate segment and site when the rate or site changes inside the period.
- The day or hourly rate never falls below the minimum-wage `LabourRules` row effective on the work date converted by the policy divisor → `409 SALARY_BELOW_MINIMUM`.
- Cash payment: each payslip has one `PaymentLines` row with method `Cash` (`domains/hr/payroll-bank-files.md`) marked paid by conditional update `WHERE "Status" = 'Sent'` with the payer, time and a receipt (signature or thumbprint image in private storage); a second "paid" on the same line → `409 PAYMENT_STATE_CONFLICT`.
- Tenant filter and site scope on every query, UPDATE and DELETE; a supervisor records attendance only for workers assigned to their site on that date; another site's or tenant's worker id → `404`. Supervisors never see rates or totals unless the policy grants it.

### Standard — adds

- Social insurance for irregular or daily workers follows the rule rows the accountant enters for that category (contribution basis, who pays, registration) in `domains/hr/social-insurance-egypt.md`; workers without the required registration are flagged, not silently excluded.
- Income tax on weekly pay: the accountant's method (aggregate by calendar month of the pay date, or annualise per period) is a policy row read by `domains/hr/income-tax-egypt.md`; a week that spans two months is taxed in the month of its pay date by default.
- Leave and public holidays: entitlement for part-time and daily workers (pro-rated by days worked, or none) and whether an official holiday is paid are policy rows (`domains/hr/leave-balances.md`, `domains/hr/official-holidays-egypt.md`).
- Working-time limits apply to them as to everyone (`domains/hr/working-hours-labour-law-egypt.md`); a daily sheet over the daily maximum is a validation error, not overtime by default.
- Payment by wallet or bank where the worker has one; cash sheets are generated per site from the locked run, listing only name, code and net.
- Cost allocation: each day's amount carries the site or project of that day, so a worker split between two sites is costed correctly on one payslip.

### Advanced — adds

- Daily pay-out: a daily pay group whose run is calculated and locked at the end of each day; same states, same controls.
- Conversion review: a worker employed continuously beyond the threshold in the lawyer's policy row (days within a window) raises an HR task; the system never converts the contract by itself.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Day rate 400 EGP until Tuesday, 450 from Wednesday; worked Saturday–Thursday | Two lines: 4 days × 400 = 1,600.00 and 2 days × 450 = 900.00; net before deductions 2,500.00 |
| Half day on Thursday at a day rate of 412.75 | 1 half-day unit: 41,275 ÷ 2 = 20,637.5 → 206.38 (half-up, once) |
| Hourly worker, 52.50 an hour, 440 minutes | 440 × 5,250 ÷ 60 = 38,500 → 385.00 |
| Worker on site A Sunday–Tuesday and site B Wednesday–Thursday | One payslip; day lines carry their site for costing; each supervisor saw only their days |
| Supervisor enters 14 hours for a worker on one day, daily maximum 600 minutes | `400 VALIDATION_FAILED` on that day unless approved as overtime |
| Week 27 March – 2 April paid on 3 April | Taxed in April (month of the pay date, the default method) unless the accountant's row says otherwise; insurance per the accountant's row for this category |
| Day rate below the minimum-wage row converted to a day | `409 SALARY_BELOW_MINIMUM` on saving the rate |
| Cash sheet marked paid twice for the same worker | Second attempt `409 PAYMENT_STATE_CONFLICT`; one receipt |
| Attendance for Monday corrected after the week's run was locked | Adjustment row consumed by next week's run |
| Supervisor of site A opens the attendance sheet of site B, or of another tenant | `404` |
| Data at 100×: 3,000 seasonal workers paid weekly, 18,000 worker-days a week | Quantities from one `GROUP BY EmploymentId, rate segment` over `AttendanceDays` on `(TenantId, ShiftDate)`; rates for the chunk loaded with one `inArray`; lines written by one multi-row upsert per chunk of 500 |
| Twice / parallel: the weekly calculation started twice | Singleton key per run as in `domains/hr/payroll-runs.md`; per-employee upserts give the same result |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TWorkDay = { WorkDate: string; HalfDays: bigint; SiteId: string }
type TRate = { AmountMinor: bigint; EffectiveFrom: string; EffectiveTo: string | null }

export function DailyLines(Days: TWorkDay[], Rates: TRate[]) {
  const Lines = new Map<string, { RateMinor: bigint; HalfDays: bigint; From: string; To: string; SiteId: string }>()
  for (const D of [...Days].sort((A, B) => A.WorkDate.localeCompare(B.WorkDate))) {
    const Rate = Rates.find((R) => R.EffectiveFrom <= D.WorkDate && (R.EffectiveTo === null || R.EffectiveTo > D.WorkDate))
    if (!Rate) throw new AppError("RATE_MISSING", 409, { WorkDate: D.WorkDate })
    const Key = `${Rate.EffectiveFrom}:${D.SiteId}`
    const Line = Lines.get(Key) ?? { RateMinor: Rate.AmountMinor, HalfDays: 0n, From: D.WorkDate, To: D.WorkDate, SiteId: D.SiteId }
    Line.HalfDays += D.HalfDays
    Line.To = D.WorkDate
    Lines.set(Key, Line)
  }
  return [...Lines.values()].map((L) => ({ ...L, PayItemCode: "DAILY_WAGE", AmountMinor: (L.HalfDays * L.RateMinor + 1n) / 2n }))
}
```

One line per rate segment and site; half-day units times the day rate, divided by two with half-up rounding once per line. `From` and `To` are the first and last day of that segment and site, so a line may skip days spent at another site; the days themselves stay on the attendance rows. Missing rate data fails the employee's calculation loudly, as the run model requires.

## Verify

- [ ] `[M]` A rate change mid-week produces two lines priced by work date (fixture test).
- [ ] `[M]` A supervisor cannot record attendance for a worker outside their site (404).
- [ ] `[S]` A cash line cannot be marked paid twice; the receipt is required.
- [ ] `[S]` The weekly run recalculated twice yields identical lines.
- [ ] `[A]` A worker past the continuity threshold raises one review task, and the contract is unchanged.

## Pitfalls

- **Daily workers paid from a spreadsheet outside payroll** → no tax, insurance or audit trail → same run model, own pay group.
- **Rate taken from today when paying last week** → mid-week changes priced wrong → rate effective on the work date.
- **Assuming monthly staff rules for leave, holidays and insurance** → over- or under-paying a whole crew → policy rows confirmed by the accountant and lawyer.

## Related

`domains/hr/payroll-runs.md` · `domains/hr/attendance-shifts.md` · `domains/hr/salary-structures-grades.md` · `domains/hr/payroll-bank-files.md` · `domains/hr/social-insurance-egypt.md` · `domains/hr/official-holidays-egypt.md`
