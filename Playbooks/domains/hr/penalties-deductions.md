# Disciplinary penalties and pay deductions

- **Situation:** الجزاءات, a warning or a deduction of days' pay for an offence, lateness penalties that escalate (first time warning, then a quarter day), the penalty schedule (لائحة الجزاءات), investigation before a penalty, monthly cap on deductions, appeals, deductions for damaged equipment, "الخصم زاد عن الحد القانوني", "الجزا اتلغى بعد ما المرتب اتقفل".
- **Skip when:** the deduction is a loan or advance installment (`domains/hr/payroll-loans.md`) or a lateness rule only shown on reports with no pay effect (`domains/hr/attendance-shifts.md`).
- **Decision:** a penalty is a `DisciplinaryActions` row that must reference an offence in the tenant's approved penalty schedule (a versioned table entered by HR and confirmed by the owner's lawyer), pass a recorded investigation step when its type requires one, and be approved by someone other than the reporter; its money effect is days or minutes of the daily wage effective on the offence date, written as a deduction `PayrollAdjustments` row for the period it is applied in, capped per month by the `LabourRules` row `PenaltyMaxDaysPerMonth`, with the excess carried forward or waived by policy, never silently dropped; a cancelled or overturned penalty is a reversing adjustment. The legal limits (cap per month and per offence, time bars, where deducted amounts go) are dated rows the lawyer confirms under Law 14 of 2025; codes and states are defaults when the project has none.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Occasional manual penalties approved by HR, deducted in payroll with the cap |
| Standard | Penalty schedule with escalation, investigations, automatic lateness penalties from attendance, appeals |
| Advanced | Several legal entities or schedules, committee decisions, damage recovery, penalty fund reporting |

## Rules

### Minimum — always, never cut

- `PenaltySchedules (TenantId, Version, EffectiveFrom, ConfirmedBy)` with `PenaltyRules (ScheduleVersion, OffenceCode, Occurrence, ActionType, Days or Minutes, RequiresInvestigation)`; the rule used is the one effective on the **offence date**.
- `DisciplinaryActions (TenantId, EmploymentId, OffenceCode, OffenceDate, Occurrence, ActionType, Units, Status, ReportedBy, ApprovedBy, InvestigationId)`; statuses `Proposed → Approved → Applied`, plus `Cancelled` and `Overturned`.
- Money: amount = units × daily wage on the offence date (`domains/hr/salary-structures-grades.md`, divisor from policy), integer minor units, rounded once (`backend/data/money.md`). The amount is computed by the server; a client amount is ignored.
- Cap: the run sums penalty days applied to one employee in the period and never deducts beyond `PenaltyMaxDaysPerMonth` (and any per-offence max); the excess becomes a carried-forward adjustment or is waived, per the policy row, with a visible line.
- A penalty whose type requires investigation cannot be approved without a closed investigation record (employee heard, date, minutes) → `409 PENALTY_INVESTIGATION_REQUIRED` (default code).
- Time bars (how long after discovery a penalty may be imposed) are a `LabourRules` row; a late proposal → `409 PENALTY_TIME_BARRED`.
- Approval by a user with `Hr.ApprovePenalties` who is not the reporter and not the employee → else `403 PENALTY_SELF_APPROVAL`; every step audited (`backend/data/audit-log.md`).
- Tenant filter and HR scope in every query, UPDATE and DELETE; a line manager may propose for their reports only; another tenant's or out-of-scope id → `404`. Reason text ≤ 1,000 chars.

### Standard — adds

- Occurrence counting for escalation is per offence code within the window the schedule states (default rolling 6 months), counted from approved actions only, under a lock on the employment row so two proposals cannot both be "first".
- Automatic lateness penalties come from `AttendanceDays` by a job, unique `(TenantId, EmploymentId, OffenceCode, OffenceDate)`, created as `Proposed` for the manager to confirm unless the tenant sets them to auto-approve.
- The employee is notified with the schedule rule and may appeal within the policy's window; an appeal pauses `Applied` if the run has not been locked yet.
- Applying writes the deduction adjustment with `SourceType = 'DisciplinaryAction'` and `SourceId`, unique on the source; cancelling or overturning after the adjustment was consumed by a locked run writes a positive reversing adjustment.
- Where the law sends deducted amounts to a fund for workers rather than to the employer, the accountant's posting rule decides the journal line; the payroll line is the same.
- Damage deductions (lost or broken equipment) are a separate action type with their own cap and approval, never mixed into the penalty cap without the lawyer's rule.

### Advanced — adds

- Committee decisions for severe actions (suspension, dismissal) record each member's vote; dismissal routes to offboarding (`domains/hr/employee-onboarding-offboarding.md`).
- Reports of penalties per department and offence for the labour office when requested.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Three approved penalties in March totalling 7 days, cap 5 per month | March deducts 5 days; the 2-day excess carried to April or waived per policy, shown as a line |
| Penalty proposed 45 days after the offence was discovered, time bar 30 days | `409 PENALTY_TIME_BARRED` |
| Salary raised on the 15th, offence on the 10th | Daily wage of the 10th (old salary) |
| Penalty overturned on appeal after March was locked | Positive reversing adjustment in the next run; March payslip unchanged |
| Employee on unpaid leave all month, net zero | Nothing deducted; the penalty carried forward per policy, never a negative net |
| Second lateness in the window, rule "2nd = quarter day" | Occurrence 2 from approved actions; a cancelled first one does not count |
| Manager approves a penalty he reported himself | `403 PENALTY_SELF_APPROVAL` |
| Manager proposes a penalty for an employee outside his team or tenant | `404` |
| Penalty type requiring investigation approved without one | `409 PENALTY_INVESTIGATION_REQUIRED` |
| Data at 100×: 10,000 employees, daily lateness job | One `INSERT … SELECT … ON CONFLICT DO NOTHING` per day from `AttendanceDays` on index `(TenantId, ShiftDate)`; schedule loaded once; payroll caps with one `GROUP BY EmploymentId` per chunk |
| Twice / parallel: two managers propose the "first" lateness penalty at once | Employment row lock: one is occurrence 1, the other occurrence 2 per the counted approved actions; the daily job's unique key stops duplicates |
| Twice / parallel: apply retried after a timeout | Unique adjustment on `(SourceType, SourceId)`: one deduction |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function CapPenalties(Penalties: { Id: string; Days: bigint; AmountMinor: bigint }[], MaxDays: bigint) {
  let Left = MaxDays
  const Applied: { Id: string; AmountMinor: bigint }[] = []
  const Carried: { Id: string; Days: bigint; AmountMinor: bigint }[] = []
  for (const P of Penalties) {
    const Take = P.Days <= Left ? P.Days : Left
    const TakeAmount = Take === P.Days ? P.AmountMinor : (P.AmountMinor * Take) / P.Days
    if (Take > 0n) Applied.push({ Id: P.Id, AmountMinor: TakeAmount })
    if (Take < P.Days) Carried.push({ Id: P.Id, Days: P.Days - Take, AmountMinor: P.AmountMinor - TakeAmount })
    Left -= Take
  }
  return { Applied, Carried }
}
```

`Penalties` arrive ordered by offence date, then id, so the cap always cuts the same ones. Days are half-day units in practice (`2n` = one day), as in `domains/hr/leave-balances.md`; `MaxDays` uses the same unit. The carried part keeps the remainder so applied plus carried equals the original amount.

## Verify

- [ ] `[M]` No employee's penalty deductions in a run exceed the effective monthly cap (one SQL check per run).
- [ ] `[M]` A penalty without a schedule rule, or approved by its reporter, is rejected.
- [ ] `[S]` Overturning after lock creates one positive adjustment and leaves the locked payslip unchanged.
- [ ] `[S]` The lateness job run twice creates one proposal per employee and date.
- [ ] `[A]` Committee actions record every member's decision.

## Pitfalls

- **Penalty typed as a payslip deduction by hand** → no schedule, no cap, no appeal → action → adjustment.
- **Cap applied by dropping the excess** → disputes and lost recovery → carried-forward or waived line.
- **Occurrence counted from proposals** → a rejected proposal escalates the next one → approved actions only.

## Related

`domains/hr/payroll-runs.md` · `domains/hr/attendance-shifts.md` · `domains/hr/working-hours-labour-law-egypt.md` · `domains/hr/salary-structures-grades.md` · `backend/data/audit-log.md` · `backend/workflows/approvals.md`
