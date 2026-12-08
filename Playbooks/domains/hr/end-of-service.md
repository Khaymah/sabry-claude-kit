# End of service and final settlement

- **Situation:** resignation or termination, final settlement (المخالصة النهائية), last month's pro-rata salary, paying out unused leave, end-of-service award, notice period, recovering loans, "حساب مستحقات الموظف اللي ماشي".
- **Skip when:** leavers are handled by an external payroll bureau and we only record the exit date.
- **Decision:** a final settlement is a payroll run of type `FinalSettlement` for one employment, built from the same calculators as the monthly run: salary to the last working day pro-rated by the tenant's stated method, unused leave from the leave ledger at that date, outstanding loans, and only the awards the contract or policy defines, with tax and insurance from the versioned tables; it follows the same states as the monthly run (`domains/hr/payroll-runs.md`) and, once locked, the employment is closed and anything later is an off-cycle adjustment. Encashment rules, award formulas and notice rules are policy rows with effective dates, entered by the owner's HR or lawyer, never constants. Pro-rata method, states and codes the project already uses win over these defaults.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Occasional leavers: pro-rata salary and unused leave, approved by one person |
| Standard | Loans, notice period, clearance checklist, access cut-off, insurance exit tracking |
| Advanced | Contractual awards by service bands, mass terminations, rehires, settlements paid to heirs |

## Rules

### Minimum — always, never cut

- Every query, UPDATE and DELETE filters by `TenantId`; an employment or run id of another tenant or outside the HR user's scope → 404. Creating, approving and paying a settlement need server-checked HR permissions (`backend/auth/rbac.md`), never a hidden button.
- `Employments (TenantId, EmployeeId, HireDate, LastWorkingDate, ExitReason, Status)` with dates as `date`; `LastWorkingDate` is validated at the edge (not before `HireDate`, not more than 180 days ahead, reason ≤ 500 chars); a rehire is a new employment row, so balances and loans never leak between stints.
- Exactly one run pays the final partial month: the regular run skips an employment whose `LastWorkingDate` falls in the period and has a final settlement; enforced by unique `(TenantId, EmploymentId, PeriodStart, Component)` on paid salary components.
- Pro-rata method (calendar days of the month, fixed 30-day month, or working days) is a tenant policy with an effective date, stated on the payslip line as quantity and rate.
- Unused leave = the leave ledger balance at `LastWorkingDate` including accrual up to that date (`domains/hr/leave-balances.md`) × daily rate from the policy's divisor; caps on encashable days are policy values. A negative balance is a deduction only when the policy says so.
- Outstanding loans and advances are deducted (`domains/hr/payroll-loans.md`); any shortfall becomes a receivable record, never a negative net.
- One settlement per employment: partial unique index `(TenantId, EmploymentId) WHERE "RunType" = 'FinalSettlement' AND "Status" <> 'Cancelled'`.
- Approval by someone other than the preparer; every step in the audit log (`backend/data/audit-log.md`).

### Standard — adds

- Setting `LastWorkingDate` in one transaction cancels future-dated items: pending leave after that date, shift assignments, unapproved overtime, scheduled loan installments (moved into the settlement).
- Notice period: unserved notice paid or deducted in lieu, per the contract's rule; the rule and the days are shown as lines.
- A clearance checklist (assets returned, handover) must be complete before approval, unless an approver records an override reason.
- System access ends at the end of `LastWorkingDate` in Africa/Cairo by a scheduled job, not by someone remembering.
- Insurance exit (the termination form HR files with the social insurance office; HR confirms the current form and deadline) is tracked as a dated task with the submission reference.
- A late input (punch correction, overtime approval) while the settlement is `Draft` recalculates it; after lock it becomes an off-cycle adjustment.

### Advanced — adds

- End-of-service award only when a contract or policy defines it: formula by service bands from a policy table, service computed in whole days from `HireDate` to `LastWorkingDate`, with unpaid leave periods excluded if the policy says so.
- Mass termination: settlements generated as a batch job per employee, each its own run, so one failure does not block the others.
- Death of an employee: settlement payable to heirs as recorded by HR with supporting documents; recipients stored per line.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Last working day 17 March, regular March run open | March salary to the 17th is paid only by the settlement; the regular run skips this employment |
| Termination backdated into a locked period (salary already paid for days not worked) | The overpaid days become a deduction line in the settlement, referencing the locked run |
| Leave balance 12.5 days, encashment cap 10 | 10 days paid by policy; the rest expires with a ledger entry |
| Employee took more leave than accrued (negative balance) | Deducted only if the policy allows; otherwise written off with a ledger entry |
| Net settlement after loan deduction would be negative | Net 0; the shortfall recorded as a receivable |
| Last working day 31st, 30-day-month policy | Full 30 days paid; the stated method decides, never a guess |
| Rehired a year later | New employment; leave balance and service start fresh unless the policy links service |
| Late overtime approval after the settlement is locked | Off-cycle adjustment run for that employment |
| HR user of tenant A posts a settlement for an `EmploymentId` of tenant B | 404 `NOT_FOUND`; the employment lookup carries `TenantId`, nothing is created |
| Working-days method in a month with zero scheduled working days | 409 `PRORATA_UNDEFINED`; never a division by zero or a full month by accident |
| Data at 100×: 500 terminations in one month, 10,000 active employees | Batch job, one settlement each, progress visible; failures listed per employee; each settlement reads leave and loans by `(TenantId, EmploymentId)` indexes with policy tables loaded once per batch, so 500 settlements are ≈ 2,000 indexed queries, not a scan per employee |
| Twice / parallel: two HR users create a settlement for the same employment | Partial unique index: one settlement; the second gets `409` with the existing run id |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function ProRata(MonthlyMinor: bigint, Method: TProRataMethod, PeriodStart: string, LastDay: string, WorkingDays: { Total: number; Worked: number }) {
  const Day = (D: string) => Number(D.slice(8, 10))
  const DaysInMonth = new Date(Date.UTC(Number(PeriodStart.slice(0, 4)), Number(PeriodStart.slice(5, 7)), 0)).getUTCDate()
  const [Worked, Of] = Method === "CalendarDays" ? [Day(LastDay), DaysInMonth]
    : Method === "Fixed30" ? [Math.min(Day(LastDay), 30), 30]
    : [WorkingDays.Worked, WorkingDays.Total]
  if (Of <= 0 || Worked < 0 || Worked > Of) throw new AppError("PRORATA_UNDEFINED", 409)
  return { Quantity: Worked, Of, AmountMinor: (MonthlyMinor * BigInt(Worked) + BigInt(Of) / 2n) / BigInt(Of) }
}

export const LeaveEncashment = (BalanceHalfDays: bigint, CapHalfDays: bigint, DailyRateMinor: bigint) => {
  const Paid = BalanceHalfDays < CapHalfDays ? BalanceHalfDays : CapHalfDays
  return { PaidHalfDays: Paid, AmountMinor: (Paid * DailyRateMinor + 1n) / 2n }
}
```

`ProRata` assumes employment started before the period; a joiner who also leaves in the same month uses the same function with the start day.

## Verify

- [ ] `[M]` A leaver's final month is paid once across the regular run and the settlement (query on paid components).
- [ ] `[M]` A second settlement for the same employment is rejected by the database.
- [ ] `[S]` Setting the last working day cancels future leave and shift assignments in the same transaction.
- [ ] `[S]` Access is revoked by the job at Cairo midnight after the last working day.
- [ ] `[A]` Award by service bands matches fixture cases at each band edge.

## Pitfalls

- **Settlement computed in a spreadsheet and typed in as one amount** → no breakdown, disputes → lines from the same calculators.
- **Regular run and settlement both paying the last month** → double pay → one owner of the partial month.
- **Statutory figures hard-coded** → wrong after the next law change → policy rows with effective dates.

## Related

`domains/hr/payroll-runs.md` · `domains/hr/leave-balances.md` · `domains/hr/payroll-loans.md` · `domains/hr/social-insurance-egypt.md` · `backend/data/audit-log.md` · `backend/auth/sessions.md`
