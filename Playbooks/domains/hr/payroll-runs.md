# Payroll runs

- **Situation:** the monthly payroll, calculate salaries, draft / approve / lock, recalculate after a change, bonus or off-cycle runs, bank transfer file, "المرتبات اتحسبت مرتين", "عايز اعدل مرتب شهر اتقفل".
- **Skip when:** salaries are computed in an external payroll system and we only store the result; then import payslips as data (`backend/files/import-export.md`).
- **Decision:** a run is one row per tenant, period and run type with states `Draft → Calculated → Approved → Locked → Paid`; calculation is an idempotent job that rebuilds results for a `Draft` or `Calculated` run from snapshotted inputs and stores the version id of every rule table it used; nothing in a `Locked` run ever changes, and every later correction is a `PayrollAdjustments` row consumed by the next open run. State names, codes and the approval chain are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Few employees, fixed salaries, one approver, payslips only |
| Standard | Attendance, overtime, leave, loans, tax and insurance feed the run; bank file; corrections after lock |
| Advanced | Several legal entities or pay groups, reversal runs, retro pay across many periods, accounting journal export |

## Rules

### Minimum — always, never cut

- Unique `(TenantId, PayGroupId, PeriodStart, RunType)` for regular runs; the period is a calendar month in the tenant's zone (`backend/data/time-zones.md`) stored as `date` columns, or the group's week or day for weekly and daily pay groups (`domains/hr/daily-part-time-workers.md`); a tenant with one monthly group still has its `PayGroupId`.
- Status moves only by conditional update (`UPDATE … SET "Status" = 'Approved' WHERE "Id" = $1 AND "Status" = 'Calculated' AND "TenantId" = $2 RETURNING`); no row → `409 PAYROLL_STATE_CONFLICT` (default code) with the current status.
- Amounts are `bigint` minor units with one stated rounding rule (`backend/data/money.md`); the run header stores totals and a check job (or `CHECK` via trigger) proves header totals = sum of payslip totals.
- `Locked` is final: no update path exists for a locked run's lines. A correction is a `PayrollAdjustments (TenantId, EmployeeId, Amount, PayItemCode, Reason, SourceType, SourceId, SourcePeriod, SourceRunId, CreatedBy, ConsumedByRunId)` row: `Amount` is `bigint` minor units, signed in the pay item's direction (positive adds to that earning or deduction, negative reverses it); `SourceType`, `SourceId` and `SourcePeriod` (`date`) are `NOT NULL` and name what produced it (a bonus award, a penalty, a retro salary change, a benefit difference), with unique `(TenantId, EmployeeId, SourceType, SourceId, PayItemCode, SourcePeriod)` so a retried writer inserts once (`ON CONFLICT DO NOTHING`).
- The approver is a different user from the one who calculated (`backend/auth/rbac.md`); every transition is in the audit log (`backend/data/audit-log.md`).
- Payroll data is readable only by payroll roles; tenant filter on every query (`backend/data/multi-tenancy.md`).

### Standard — adds

- Calculation runs as a job with `singletonKey` `Payroll:<RunId>` on a queue created with a `singleton` or `exclusive` policy (on the default `standard` policy the key is ignored, `backend/reliability/background-jobs.md`): per employee, a pure function of snapshotted inputs (salary, attendance days, approved overtime, leave, loan installments, adjustments, rule versions) writes that employee's results by upsert, in chunks; the run becomes `Calculated` only when every employee succeeded, otherwise it stays `Draft` with a per-employee error list.
- Rule tables (tax, insurance, overtime rates) are read by effective date for the period, and their version ids are stored on each payslip, so a recalculation next month cannot reach back (`domains/hr/income-tax-egypt.md`, `domains/hr/social-insurance-egypt.md`).
- Any change to an input of a `Calculated` run (late punch correction, approved overtime, new hire) marks it `Stale`; approval of a stale run is `409` until it is recalculated.
- Employees included = employed on any day of the period; joiners are pro-rated by the tenant's stated method (calendar days, 30-day month or working days). A leaver whose last working day falls in the period and who has a final settlement is skipped: the settlement pays that month (`domains/hr/end-of-service.md`).
- Unconsumed adjustments are picked up by the next run that is calculated, and stamped with its id in the same transaction as the lock.
- Negative net pay blocks approval of that payslip unless the policy carries the shortfall to the next run as an adjustment.
- The bank transfer file is generated from the locked run only, once per run version; regenerating returns the same file. It holds account numbers: private storage, a short-lived signed URL after a `Payroll.Pay` permission check, never logged or emailed as an attachment.

### Advanced — adds

- Reversal: a locked run that was wrong is reversed by an off-cycle run with negated lines, then a corrected run; the original stays readable.
- Retro pay: a salary change effective three months back produces one adjustment per affected month, computed with each month's rule versions.
- Accounting export: a journal per locked run (salaries expense, payables, tax and insurance liabilities) that balances to zero.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attendance correction approved while the run is `Calculated` | Run becomes `Stale`; approve returns `409` until recalculated |
| Salary error found after the run is `Locked` | An adjustment row; the next run shows it as its own line with the reason; the locked payslip is unchanged |
| Correction for an employee who already left | Paid or recovered in an off-cycle run, not left waiting for a regular run that excludes them |
| Employee hired on the 18th | Pro-rated by the stated method; included in this period |
| Approve clicked while calculation is still running | `409`: run is `Draft`, not `Calculated` |
| Calculation job crashes after 4,000 of 10,000 employees | Retry upserts per employee; results identical; the run reaches `Calculated` only when all succeed |
| No tax or insurance table effective for the period | Those employees fail with a named error; the run cannot reach `Calculated` |
| An admin tries to unlock a locked run | No such action; reversal run (Advanced) or adjustments |
| A different tenant's run id in the URL | `404 NOT_FOUND` from the follow-up lookup, never the other tenant's status |
| The user who calculated clicks Approve | `403 PAYROLL_SELF_APPROVAL`; status unchanged |
| Data at 100×: 10,000 employees, ≈200,000 payslip lines a run | Chunks of 500 employees per job, inputs loaded with one `inArray` query per input table per chunk, results written by one multi-row upsert per chunk, each chunk its own short transaction (`quality/performance/round-trips.md`); index `(TenantId, RunId, EmployeeId)` on payslips and lines |
| Twice / parallel: two admins click Calculate at once | `singletonKey` on a `singleton`/`exclusive` queue keeps one job; the second request returns the running job's status |
| Twice / parallel: Lock clicked twice, or a regular and an off-cycle run carry the same adjustment | Conditional update: one lock, the second click gets `409 PAYROLL_STATE_CONFLICT` with the current status; a run whose adjustment another run already consumed fails its lock with `409 PAYROLL_ADJUSTMENT_TAKEN` and is recalculated, so the adjustment is paid once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function TransitionRun(Ctx: TCtx, RunId: string, From: TRunStatus, To: TRunStatus) {
  RequirePermission(Ctx, To === "Approved" ? "Payroll.Approve" : "Payroll.Run")
  const [Run] = await db.update(PayrollRuns).set({ Status: To, UpdatedBy: Ctx.UserId })
    .where(and(eq(PayrollRuns.Id, RunId), eq(PayrollRuns.TenantId, Ctx.TenantId), eq(PayrollRuns.Status, From),
      To === "Approved" ? ne(PayrollRuns.CalculatedBy, Ctx.UserId) : undefined))
    .returning()
  if (Run) return Run
  const [Current] = await db.select({ Status: PayrollRuns.Status, CalculatedBy: PayrollRuns.CalculatedBy }).from(PayrollRuns)
    .where(and(eq(PayrollRuns.Id, RunId), eq(PayrollRuns.TenantId, Ctx.TenantId)))
  if (!Current) throw new AppError("NOT_FOUND", 404)
  if (To === "Approved" && Current.CalculatedBy === Ctx.UserId) throw new AppError("PAYROLL_SELF_APPROVAL", 403)
  throw new AppError("PAYROLL_STATE_CONFLICT", 409, { Expected: From, Current: Current.Status })
}

export async function LockRun(TenantId: string, RunId: string, ActorId: string) {
  return db.transaction(async (Tx) => {
    const [Run] = await Tx.update(PayrollRuns).set({ Status: "Locked", LockedBy: ActorId, LockedAt: sql`now()` })
      .where(and(eq(PayrollRuns.Id, RunId), eq(PayrollRuns.TenantId, TenantId), eq(PayrollRuns.Status, "Approved")))
      .returning()
    if (!Run) throw new AppError("PAYROLL_STATE_CONFLICT", 409, { Expected: "Approved" })
    const OnLines = await Tx.selectDistinct({ Id: PayslipLines.AdjustmentId }).from(PayslipLines)
      .where(and(eq(PayslipLines.TenantId, TenantId), eq(PayslipLines.RunId, RunId), isNotNull(PayslipLines.AdjustmentId)))
    if (OnLines.length === 0) return Run
    const Stamped = await Tx.update(PayrollAdjustments).set({ ConsumedByRunId: RunId })
      .where(and(eq(PayrollAdjustments.TenantId, TenantId), isNull(PayrollAdjustments.ConsumedByRunId),
        inArray(PayrollAdjustments.Id, OnLines.map((L) => L.Id!))))
      .returning({ Id: PayrollAdjustments.Id })
    if (Stamped.length !== OnLines.length) throw new AppError("PAYROLL_ADJUSTMENT_TAKEN", 409, { RunId })
    return Run
  })
}
```

Only adjustments that actually appear on this run's lines are consumed, so an adjustment created after calculation waits for the next run; one already consumed by another run rolls the lock back.

## Verify

- [ ] `[M]` No update statement targets `PayslipLines` of a run whose status is `Locked` (code search plus a test that tries).
- [ ] `[M]` The same user cannot calculate and approve one run (403); another tenant's run id returns 404.
- [ ] `[S]` Recalculating a run twice with no input change yields byte-identical results.
- [ ] `[S]` A punch correction after calculation blocks approval until recalculation.
- [ ] `[A]` Each locked run's journal sums to zero.

## Pitfalls

- **Editing a locked payslip to fix an error** → bank paid one amount, records show another → adjustment row.
- **Reading today's tax table when recalculating an old month** → history changes → version ids on the payslip.
- **One giant transaction for 10,000 employees** → locks for minutes, all-or-nothing retries → per-employee upserts in chunks.
- **Calculation in the HTTP request** → timeouts and double runs → a job with a singleton key.

## Related

`domains/hr/payslips.md` · `domains/hr/attendance-shifts.md` · `domains/hr/overtime.md` · `domains/hr/payroll-loans.md` · `backend/data/money.md` · `backend/reliability/background-jobs.md` · `backend/data/audit-log.md`
