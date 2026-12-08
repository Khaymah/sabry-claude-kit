# Payroll loans and salary advances

- **Situation:** سلفة, salary advance, employee loan repaid by monthly deduction from salary, installment deducted on the payslip, early settlement, skip a month, employee leaves with a loan outstanding, "القسط اتخصم مرتين".
- **Skip when:** the loan is a consumer installment plan for customers (`domains/fintech/installments.md`), or advances are paid and recovered entirely outside payroll.
- **Decision:** an advance or loan is a `PayrollLoans` row with a schedule of `LoanInstallments` generated once at approval (the scheduling rules of `domains/fintech/installments.md` apply); each payroll run deducts the due installments as payslip lines linked to the installment, capped by a maximum share of the month's pay from policy, and an installment counts as recovered only when its run is locked. Early settlement, skips and postponements are new rows, never edits. Egyptian labour law limits deductions from wages; the cap is a configurable value with an effective date that the owner's HR or lawyer confirms, not a constant. Status names, codes and the remainder rule the owner or project already uses win over these defaults.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One-off salary advances recovered in the same or next month |
| Standard | Multi-month loans, deduction cap, skips, early settlement, recovery at termination |
| Advanced | Several concurrent loans with priority, interest or fees, loan limits by grade or salary multiple |

## Rules

### Minimum — always, never cut

- `PayrollLoans (TenantId, EmployeeId, PrincipalMinor, Currency, Status, ApprovedBy, DisbursedAt)` and `LoanInstallments (TenantId, LoanId, Number, DuePeriod, AmountMinor, RecoveredMinor, PostponedMinor, RecoveredByRunId, Status)`, unique `(TenantId, LoanId, Number)`, `CHECK ("RecoveredMinor" >= 0 AND "PostponedMinor" >= 0 AND "RecoveredMinor" + "PostponedMinor" <= "AmountMinor")`. Schedule sums exactly to the principal (`backend/data/money.md`).
- Approval by a role other than the requester, recorded in the audit log; the employee cannot approve their own loan.
- A payslip deduction line references `LoanInstallmentId`; the installment's `RecoveredMinor` moves only in the transaction that locks the run (`domains/hr/payroll-runs.md`). In a `Draft` or `Calculated` run the deduction is tentative and recalculation recreates it identically.
- Disbursement is recorded once (`DisbursedAt`, method, reference); a disbursement through payroll is a non-taxable earning line by default, or a payment outside payroll; the owner states which.
- Every query, UPDATE and DELETE is tenant-filtered; employees see only their own loans; a foreign loan id → 404. Edge bounds: principal 1 piaster up to the policy's maximum (never above 10^12), term 1–60 months, reason ≤ 500 chars.

### Standard — adds

- Deduction cap: the total of loan deductions in a month is at most `MaxDeductionBps` of the base the policy names (net or gross); the excess of the due installment becomes a `Postponed` remainder row due next period, never dropped.
- A skip approved for a month moves that installment to the end of the schedule as a new row; the original is marked `Skipped` with the approval reference.
- Early settlement: a payment (cash, transfer or a payroll line) is allocated to the remaining installments oldest first under a lock on the loan's installments; the loan becomes `Settled` when all are recovered.
- A new loan while one is active is either blocked (partial unique index on `(TenantId, EmployeeId) WHERE "Status" = 'Active'`) or allowed by policy with recovery oldest loan first.
- At termination the remaining balance is a deduction in the final settlement (`domains/hr/end-of-service.md`); whatever the settlement cannot cover becomes an employee receivable record, not a negative payslip.
- Limits (maximum principal as a salary multiple, maximum term) are policy rows with effective dates.

### Advanced — adds

- Interest or admin fees follow `domains/fintech/installments.md` Advanced; check with the owner whether charging interest to employees is allowed for them before building it.
- Priority between loan types (advance before loan) is a policy order, applied identically in every run.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 10,000 EGP over 3 months | 3,333.33, 3,333.33, 3,333.34 (remainder on the named installment) |
| Installment 3,000 due, cap allows 2,000 this month | Deduct 2,000; a postponed row of 1,000 due next period |
| Employee on unpaid leave all month, net zero | Nothing deducted; the installment postponed by rule, not deducted into a negative net |
| Run recalculated three times before approval | One tentative deduction per installment each time; `RecoveredMinor` unchanged until lock |
| Early settlement requested while the month's run is `Approved` with an installment on it | `409` until the run is locked, or settle only the installments not on that run |
| Employee resigns with 5,000 outstanding, final settlement nets 3,000 | Settlement deducts 3,000; a receivable of 2,000 is recorded; no negative payslip |
| Loan approved after the month's run was calculated | Run becomes stale; the first installment appears after recalculation, or next month per the due period |
| Loan of another tenant's employee by id | `404` |
| Data at 100×: 10,000 employees, 30,000 open installments | Payroll loads due installments for a chunk of employees in one query on `(TenantId, DuePeriod, Status)`; lock recovers them in one `UPDATE … FROM "PayslipLines"` on index `(TenantId, RunId)` |
| Twice / parallel: the lock transaction retried after a timeout | Recovery is stamped with the run id; an installment already recovered by that run is skipped |
| Twice / parallel: two clicks on "settle loan" | Idempotency key on the request (`backend/reliability/idempotency.md`) plus conditional update `WHERE "Status" = 'Active'`: one settlement |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function PlanDeductions(Due: { InstallmentId: string; OpenMinor: bigint }[], CapMinor: bigint) {
  let Left = CapMinor
  return Due.map((D) => {
    const Take = D.OpenMinor < Left ? D.OpenMinor : Left
    Left -= Take
    return { InstallmentId: D.InstallmentId, DeductMinor: Take, PostponeMinor: D.OpenMinor - Take }
  })
}

export async function RecoverOnLock(Tx: TTx, TenantId: string, RunId: string, Expected: number) {
  const Rows = await Tx.execute(sql`
    UPDATE "LoanInstallments" I
    SET "RecoveredMinor" = I."RecoveredMinor" + L."AmountMinor", "RecoveredByRunId" = ${RunId}
    FROM "PayslipLines" L
    WHERE L."TenantId" = ${TenantId} AND L."RunId" = ${RunId} AND L."LoanInstallmentId" = I."Id"
      AND I."TenantId" = ${TenantId} AND I."RecoveredByRunId" IS NULL
      AND I."RecoveredMinor" + I."PostponedMinor" + L."AmountMinor" <= I."AmountMinor"
    RETURNING I."Id"`)
  if (Rows.length !== Expected) throw new AppError("LOAN_RECOVERY_CONFLICT", 409, { RunId })
}
```

`RecoverOnLock` runs inside the run's lock transaction as one set-based statement (unique `(TenantId, RunId, LoanInstallmentId)` on loan lines), so 10,000 installments are one round trip, not 10,000; `Expected` is the count of loan lines on the run, and a retry after a committed lock never reaches it because the run is already `Locked`. Postponed remainders are inserted as new installment rows by the same transaction, and the original's `PostponedMinor` is set to the same amount, so its open amount (`AmountMinor − RecoveredMinor − PostponedMinor`) is zero and the remainder is counted once.

## Verify

- [ ] `[M]` Recalculating a draft run twice never changes `RecoveredMinor`.
- [ ] `[M]` A schedule always sums to the principal.
- [ ] `[S]` With a cap below the due installment, the remainder appears as a new row due next period.
- [ ] `[S]` A termination with a loan outstanding produces a deduction and, if short, a receivable.

## Pitfalls

- **Marking installments paid at calculation time** → recalculation deducts twice → recover only on lock.
- **Deducting the full installment regardless of pay** → negative or illegal net → cap from policy, postpone the rest.
- **Editing the schedule to skip a month** → history lost → new rows with approval references.

## Related

`domains/fintech/installments.md` · `domains/hr/payroll-runs.md` · `domains/hr/payslips.md` · `domains/hr/end-of-service.md` · `backend/data/money.md` · `backend/reliability/idempotency.md`
