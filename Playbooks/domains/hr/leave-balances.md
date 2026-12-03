# Leave balances

- **Situation:** annual, casual, sick or unpaid leave, leave requests and approvals, monthly accrual, carry-over to next year, half days, overlapping requests, "رصيد الاجازات غلط", a policy change that applies from an earlier date.
- **Skip when:** leave is tracked only as a note with no balance and no effect on pay.
- **Decision:** a balance is the sum of an append-only `LeaveLedger` (accrual, carry-over, expiry, taken, reversal, adjustment) per employee, leave type and leave year, in integer half-day units; requests are stored as half-day slot ranges so overlaps are rejected by a database exclusion constraint, and approval writes the "taken" entry under a lock on the employee's balance. Entitlements, accrual and carry-over caps are policy rows with effective dates, never constants: statutory minimums under Egyptian labour law (by years of service, age or condition) are entered by the owner's HR or lawyer and change with the law. Status names, codes and units the project already uses win over these defaults.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One leave type, yearly grant, manual approval |
| Standard | Several types, monthly accrual, carry-over, half days, unpaid leave reaching payroll |
| Advanced | Hourly leave, per-country or per-grade policies, retroactive policy changes, multi-level approvals |

## Rules

### Minimum — always, never cut

- Amounts are integers in half-days (`Units`, 2 = one day); hourly leave uses minutes in a separate type. Never `numeric` days with floats.
- The balance is `SUM(Units)` of the ledger; a cached `LeaveBalances` row is changed only in the same transaction as its ledger entry (`backend/data/money.md`, ledger rule).
- The number of days a request consumes is computed on the server from the work calendar (weekly off days and public holidays per the tenant policy), never taken from the client.
- Overlap is a constraint, not an `if`: a request stores `Slots int4range` of half-day indexes and `EXCLUDE USING gist ("TenantId" WITH =, "EmployeeId" WITH =, "Slots" WITH &&) WHERE ("Status" IN ('Pending', 'Approved'))`, which needs `CREATE EXTENSION btree_gist` for the uuid columns.
- Approval is a conditional update `WHERE "Status" = 'Pending'`, and inside the same transaction the balance row is locked `FOR UPDATE`, checked and debited; insufficient balance is `409 LEAVE_BALANCE_INSUFFICIENT` (default code; keep the project's) unless the type allows negative balance.
- Tenant filter on every query, UPDATE and DELETE; a manager sees and approves only their scope (`backend/auth/scoped-access.md`), never their own request, and the scope is part of the approving `UPDATE`'s `WHERE`. A request outside tenant or scope → 404.
- Edge bounds: dates are real `YYYY-MM-DD` within the current and next leave year, a request spans at most 366 days, the reason ≤ 500 chars, half flags are `0 | 1`; the leave type belongs to the tenant.

### Standard — adds

- Pending requests reserve: available = balance − pending units, so two pending requests cannot together exceed the balance.
- Accrual runs monthly as a job, one entry per `(EmployeeId, LeaveTypeId, Period)` (unique key); joiners and leavers are pro-rated from the hire or last working date by the policy's stated rule.
- Carry-over runs at the leave-year boundary in Africa/Cairo: carried amount = min(balance, cap) as a `CarryOver` entry in the new year with its own expiry date; the excess is an `Expiry` entry in the old year.
- A request across the leave-year boundary consumes from each year's balance for its own days.
- Cancelling an approved request writes a `Reversal` entry; if the days were inside a locked payroll period and were unpaid, the refund is a payroll adjustment (`domains/hr/payroll-runs.md`).
- Unpaid leave days flow to payroll as a quantity, priced there with the salary in effect on those days.

### Advanced — adds

- Retroactive policy change: recompute what accrual should have been since `EffectiveFrom` and post the difference as `Adjustment` entries with the policy version id; old entries are never rewritten, taken leave is never undone.
- Multi-level approval chains per type and length, with escalation after a timeout job.
- Leave encashment and the unused balance at termination are read from the ledger by `domains/hr/end-of-service.md`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Morning half-day and afternoon half-day on the same date, two requests | Both accepted: their slots do not overlap |
| Full-day request overlapping a pending half-day | `409` from the exclusion constraint, naming the conflicting request |
| Five-day request spanning a Friday and a public holiday | Consumes only working days per the policy; the holiday is not deducted unless the policy says holidays inside leave count |
| Request covering only weekly off days | `400`: consumes zero days |
| Employee hired on 15 March, monthly accrual | March accrual pro-rated by the stated rule; no full-month grant |
| Policy change on 1 June effective 1 January | Adjustment entries for the difference since January; earlier entries untouched |
| Request from 30 December to 2 January | Two consumption entries, one per leave year |
| Sick leave beyond the paid allowance | The excess days are typed unpaid by the policy, not refused silently |
| Old balances imported with fractions (`2.75` days) | Rejected by the import with row numbers, or converted by an owner-stated rule; never truncated quietly |
| Manager approves a request id of an employee outside their team or tenant | `404 NOT_FOUND`; the scope is in the `UPDATE`'s `WHERE`, nothing changes |
| Data at 100×: 10,000 employees, ten years of ledger (≈2M entries) | Cached balance row per `(EmployeeId, LeaveTypeId, LeaveYear)`; full sums only in a reconciliation job; index `(TenantId, EmployeeId, LeaveTypeId, LeaveYear)` |
| Twice / parallel: two managers approve two requests that each need the last 2 days | Balance row locked; first commits, second gets `409 LEAVE_BALANCE_INSUFFICIENT` |
| Twice / parallel: the same request approved by two managers at once | Conditional `WHERE "Status" = 'Pending'`: one ledger entry; the second gets `409 LEAVE_NOT_PENDING` |

## Example — Standard, Bun + Hono + Drizzle

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE "LeaveRequests" ADD CONSTRAINT "LeaveRequestsNoOverlap"
  EXCLUDE USING gist ("TenantId" WITH =, "EmployeeId" WITH =, "Slots" WITH &&)
  WHERE ("Status" IN ('Pending', 'Approved'));
```

```ts
export const HalfDaySlots = (StartDate: string, StartHalf: 0 | 1, EndDate: string, EndHalf: 0 | 1) => {
  const DayIndex = (D: string) => Date.parse(`${D}T00:00:00Z`) / 86_400_000
  return `[${DayIndex(StartDate) * 2 + StartHalf},${DayIndex(EndDate) * 2 + EndHalf + 1})`
}

export async function ApproveLeave(Ctx: TCtx, RequestId: string) {
  return db.transaction(async (Tx) => {
    const InScope = inArray(LeaveRequests.EmployeeId, Tx.select({ Id: Employees.Id }).from(Employees)
      .where(and(eq(Employees.TenantId, Ctx.TenantId), eq(Employees.ManagerId, Ctx.UserId))))
    const [Req] = await Tx.update(LeaveRequests).set({ Status: "Approved", ApprovedBy: Ctx.UserId })
      .where(and(eq(LeaveRequests.Id, RequestId), eq(LeaveRequests.TenantId, Ctx.TenantId), eq(LeaveRequests.Status, "Pending"), ne(LeaveRequests.EmployeeId, Ctx.UserId), InScope))
      .returning()
    if (!Req) {
      const [Seen] = await Tx.select({ Id: LeaveRequests.Id }).from(LeaveRequests)
        .where(and(eq(LeaveRequests.Id, RequestId), eq(LeaveRequests.TenantId, Ctx.TenantId), ne(LeaveRequests.EmployeeId, Ctx.UserId), InScope))
      throw Seen ? new AppError("LEAVE_NOT_PENDING", 409) : new AppError("NOT_FOUND", 404)
    }
    const [Bal] = await Tx.update(LeaveBalances).set({ Units: sql`${LeaveBalances.Units} - ${Req.Units}` })
      .where(and(eq(LeaveBalances.TenantId, Ctx.TenantId), eq(LeaveBalances.EmployeeId, Req.EmployeeId), eq(LeaveBalances.LeaveTypeId, Req.LeaveTypeId),
        eq(LeaveBalances.LeaveYear, Req.LeaveYear), gte(LeaveBalances.Units, Req.Units)))
      .returning()
    if (!Bal) throw new AppError("LEAVE_BALANCE_INSUFFICIENT", 409)
    await Tx.insert(LeaveLedger).values({ TenantId: Ctx.TenantId, EmployeeId: Req.EmployeeId, LeaveTypeId: Req.LeaveTypeId,
      LeaveYear: Req.LeaveYear, Kind: "Taken", Units: -Req.Units, RequestId })
  })
}
```

The conditional balance update is the lock and the check in one statement; a type that allows negative balance drops the `gte` condition. A request that crosses the leave-year boundary carries one consumption part per year, and approval runs the balance update and ledger insert once per part.

## Verify

- [ ] `[M]` Inserting two overlapping pending requests for one employee fails at the database, not only in the API.
- [ ] `[M]` Cached balance equals the ledger sum for every employee after the test suite.
- [ ] `[S]` Ten parallel approvals against a 2-day balance approve at most what fits.
- [ ] `[S]` The accrual job run twice for one month creates one entry per employee.
- [ ] `[A]` A retroactive policy change produces only `Adjustment` entries.

## Pitfalls

- **Balance as an editable number** → no history, disputes unprovable → ledger entries.
- **Overlap checked with a `SELECT` before insert** → parallel requests both pass → exclusion constraint.
- **Day count sent by the form** → holidays deducted, Fridays counted → computed on the server.
- **Year-end carry-over as an `UPDATE` of last year's row** → closed year changes → new entries in each year.

## Related

`backend/data/concurrency.md` · `backend/data/time-zones.md` · `backend/auth/scoped-access.md` · `domains/hr/attendance-shifts.md` · `domains/hr/payroll-runs.md` · `domains/hr/end-of-service.md`
