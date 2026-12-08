# Disciplinary penalties and pay deductions

- **Situation:** الجزاءات, a warning or a deduction of days' pay for an offence, lateness penalties that escalate (first time warning, then a quarter day), the penalty schedule (لائحة الجزاءات), investigation before a penalty, monthly cap on deductions, appeals, deductions for damaged equipment, "الخصم زاد عن الحد القانوني", "الجزا اتلغى بعد ما المرتب اتقفل".
- **Skip when:** the deduction is a loan or advance installment (`domains/hr/payroll-loans.md`) or a lateness rule only shown on reports with no pay effect (`domains/hr/attendance-shifts.md`).
- **Decision:** a penalty is a `DisciplinaryActions` row that must reference an offence in the tenant's approved penalty schedule (a versioned table entered by HR and confirmed by the owner's lawyer), pass a recorded investigation step when its type requires one, and be approved by someone other than the reporter; its money effect is quarter-day units of the daily wage effective on the offence date (monthly basic ÷ the policy's day divisor), written as a deduction `PayrollAdjustments` row for the period it is applied in, capped per month by the `LabourRules` row `PenaltyMaxDaysPerMonth`, with the excess carried forward or waived by policy, never silently dropped; a cancelled or overturned penalty is a reversing adjustment. The legal limits (cap per month and per offence, time bars, where deducted amounts go) are dated rows the lawyer confirms under the labour law in force (Law 14 of 2025 as of the 2025 review, to confirm); codes and states are defaults when the project has none.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Occasional manual penalties approved by HR, deducted in payroll with the cap |
| Standard | Penalty schedule with escalation, investigations, automatic lateness penalties from attendance, appeals |
| Advanced | Several legal entities or schedules, committee decisions, damage recovery, penalty fund reporting |

## Rules

### Minimum — always, never cut

- `PenaltySchedules (TenantId, Version, EffectiveFrom, ConfirmedBy)` with `PenaltyRules (TenantId, ScheduleVersion, OffenceCode, Occurrence, ActionType, QuarterDays, RequiresInvestigation)`; `QuarterDays` is an integer (`4` = one day, `1` = a quarter day); the rule used is the one effective on the **offence date**.
- `DisciplinaryActions (TenantId, EmploymentId, OffenceCode, OffenceDate, DiscoveredAt, Occurrence, ActionType, QuarterDays, AmountMinor, Status, ReportedBy, ApprovedBy, InvestigationId)`; statuses `Proposed → Approved → Applied`, plus `Cancelled` and `Overturned`.
- Money: `AmountMinor = round(MonthlyBasicMinor × QuarterDays ÷ (DayDivisor × 4))`, half-up once (`backend/data/money.md`), with the basic salary item effective on the offence date (`domains/hr/salary-structures-grades.md`) and `DayDivisor` from policy (default 30); which pay items form the base is the lawyer's row. Stored on the action at approval; a client amount is ignored.
- Cap: the run sums penalty quarter-days for one employee in the period, carried-forward ones first, and never deducts beyond `PenaltyMaxDaysPerMonth × 4` (and any per-offence max); the excess becomes a carried-forward adjustment for the next period (counted against that period's cap) or is waived, per the policy row, with a visible line. Never deduct into a negative net.
- A penalty whose type requires investigation cannot be approved without a closed investigation record (employee heard, date, minutes) → `409 PENALTY_INVESTIGATION_REQUIRED` (default code).
- Time bars (how long after discovery a penalty may be imposed) are a `LabourRules` row; a late proposal → `409 PENALTY_TIME_BARRED`.
- Approval by a user with `Hr.ApprovePenalties` who is not the reporter and not the employee → else `403 PENALTY_SELF_APPROVAL`; every step audited (`backend/data/audit-log.md`).
- Tenant filter and HR scope in every query, UPDATE and DELETE; a line manager may propose for their reports only; another tenant's or out-of-scope id → `404`. Reason text ≤ 1,000 chars.

### Standard — adds

- Occurrence is assigned at approval, not at proposal: per offence code within the window the schedule states (default rolling 6 months), counting approved and applied actions only, under a `FOR UPDATE` lock on the employment row, so two approvals at once cannot both be "first"; the action type and days come from the rule for that occurrence.
- Automatic lateness penalties come from `AttendanceDays` by a job, unique `(TenantId, EmploymentId, OffenceCode, OffenceDate)`, created as `Proposed` for the manager to confirm unless the tenant sets them to auto-approve.
- The employee is notified with the schedule rule and may appeal within the policy's window; an appeal pauses `Applied` if the run has not been locked yet.
- Applying writes the deduction adjustment (`domains/hr/payroll-runs.md`) with `Amount` = the deducted amount on the penalty's deduction `PayItemCode`, `SourceType = 'DisciplinaryAction'`, `SourceId` = the action id, `SourcePeriod` = the period it is deducted in, under the shared unique `(TenantId, EmployeeId, SourceType, SourceId, PayItemCode, SourcePeriod)`. Cancelling or overturning after a locked run consumed it writes a reversal with `SourceType = 'DisciplinaryActionReversal'` and the negated amount on the same deduction item, so the employee is paid back once; before lock, the unconsumed adjustment is deleted and the run marked `Stale`.
- Where the law sends deducted amounts to a fund for workers rather than to the employer, the accountant's posting rule decides the journal line; the payroll line is the same.
- Damage deductions (lost or broken equipment) are a separate action type with their own cap and approval, never mixed into the penalty cap without the lawyer's rule.

### Advanced — adds

- Committee decisions for severe actions (suspension, dismissal) record each member's vote; dismissal routes to offboarding (`domains/hr/employee-onboarding-offboarding.md`).
- Reports of penalties per department and offence for the labour office when requested.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Basic 9,000 EGP, divisor 30, three approved penalties in March totalling 7 days, cap 5 days | Daily wage 300.00; March deducts 1,500.00 (5 days); 600.00 (2 days) carried to April and counted first against April's cap, or waived per policy, shown as a line |
| Second lateness, rule "2nd = quarter day", basic 9,000, divisor 30 | 9,000 × 1 ÷ 120 = 75.00 |
| Penalty proposed 45 days after the offence was discovered, time bar 30 days | `409 PENALTY_TIME_BARRED` |
| Salary raised on the 15th, offence on the 10th | Daily wage of the 10th (old salary) |
| 300.00 penalty overturned on appeal after March was locked | Reversal adjustment of −300.00 on the same deduction item in the next run (employee gets 300.00 back); March payslip unchanged |
| Employee on unpaid leave all month, net zero | Nothing deducted; the penalty carried forward per policy, never a negative net |
| Second lateness in the window, the first one cancelled | Occurrence 1 again: only approved and applied actions count |
| Manager approves a penalty he reported himself | `403 PENALTY_SELF_APPROVAL` |
| Manager proposes a penalty for an employee outside his team or tenant | `404` |
| Penalty type requiring investigation approved without one | `409 PENALTY_INVESTIGATION_REQUIRED` |
| Data at 100×: 10,000 employees, daily lateness job | One `INSERT … SELECT … ON CONFLICT DO NOTHING` per day from `AttendanceDays` on index `(TenantId, ShiftDate)`; schedule loaded once; payroll caps with one `GROUP BY EmploymentId` per chunk |
| Twice / parallel: two lateness penalties for one employee approved at the same moment | Employment row lock at approval: the first becomes occurrence 1, the second counts it and becomes occurrence 2 with that rule's action; the daily job's unique key stops a duplicate for the same date |
| Twice / parallel: apply retried after a timeout | Shared unique key `(TenantId, EmployeeId, SourceType, SourceId, PayItemCode, SourcePeriod)` with `ON CONFLICT DO NOTHING`: one deduction |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const PenaltyAmount = (MonthlyBasicMinor: bigint, QuarterDays: bigint, DayDivisor: bigint) =>
  (MonthlyBasicMinor * QuarterDays * 2n + DayDivisor * 4n) / (DayDivisor * 8n)

export function CapPenalties(Penalties: { Id: string; QuarterDays: bigint; AmountMinor: bigint }[], MaxQuarterDays: bigint) {
  let Left = MaxQuarterDays
  const Applied: { Id: string; QuarterDays: bigint; AmountMinor: bigint }[] = []
  const Carried: { Id: string; QuarterDays: bigint; AmountMinor: bigint }[] = []
  for (const P of Penalties) {
    const Take = P.QuarterDays <= Left ? P.QuarterDays : Left
    const TakeAmount = Take === P.QuarterDays ? P.AmountMinor : (P.AmountMinor * Take) / P.QuarterDays
    if (Take > 0n) Applied.push({ Id: P.Id, QuarterDays: Take, AmountMinor: TakeAmount })
    if (Take < P.QuarterDays) Carried.push({ Id: P.Id, QuarterDays: P.QuarterDays - Take, AmountMinor: P.AmountMinor - TakeAmount })
    Left -= Take
  }
  return { Applied, Carried }
}
```

`Penalties` arrive with carried-forward parts first, then by offence date and id, so the cap always cuts the same ones. `MaxQuarterDays` is `PenaltyMaxDaysPerMonth × 4`. `PenaltyAmount` is half-up division in integers; a split part is floored and the carried part keeps the remainder, so applied plus carried equals the original amount. A net that cannot absorb the applied part carries the rest the same way.

## Verify

- [ ] `[M]` No employee's penalty deductions in a run exceed the effective monthly cap (one SQL check per run).
- [ ] `[M]` A penalty without a schedule rule, or approved by its reporter, is rejected.
- [ ] `[S]` Overturning after lock creates one reversal adjustment (negated deduction) and leaves the locked payslip unchanged.
- [ ] `[S]` The lateness job run twice creates one proposal per employee and date.
- [ ] `[A]` Committee actions record every member's decision.

## Pitfalls

- **Penalty typed as a payslip deduction by hand** → no schedule, no cap, no appeal → action → adjustment.
- **Cap applied by dropping the excess** → disputes and lost recovery → carried-forward or waived line.
- **Occurrence counted from proposals** → a rejected proposal escalates the next one → approved actions only.

## Related

`domains/hr/payroll-runs.md` · `domains/hr/attendance-shifts.md` · `domains/hr/working-hours-labour-law-egypt.md` · `domains/hr/salary-structures-grades.md` · `backend/data/audit-log.md` · `backend/workflows/approvals.md`
