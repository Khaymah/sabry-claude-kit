# Teacher pay per session

- **Situation:** paying teachers per class session or per hour (بالحصة، بالساعة), per student present, or a share of what the group collected (نسبة المدرس في السنتر), substitutes who taught instead of the regular teacher, sessions cancelled late, the monthly teacher statement (كشف حساب المدرس), a rate change in the middle of the month, attendance corrected after the teacher was paid.
- **Skip when:** all teachers are salaried employees with no per-session part; that is `domains/hr/payroll-runs.md`.
- **Decision:** teacher pay is computed from facts already recorded (held sessions with the teacher who actually taught, attendance counts, payment allocations), priced by the effective-dated rate on the session date, into statement lines that carry a unique source key, so each session or allocation is paid exactly once whatever the period, re-run or lateness; a locked statement never changes and every later correction is a delta line on the next one. Employees take these quantities into `domains/hr/payroll-runs.md`; contractors get statements. Rate bases, rounding, cancellation rules and codes the owner or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A fixed amount per held session, a monthly list per teacher |
| Standard | Per hour, per student present, revenue share, substitutes, late-cancellation pay, statements with approval and lock, carried-forward corrections |
| Advanced | Different rates per group and grade, bonuses on results, teacher self-service statements with disputes, withholding tax on contractor fees |

## Rules

### Minimum — always, never cut

- Who sees pay: the teacher sees only their own statements and lines; staff with `Payroll.Teachers` see all. Another teacher's statement id, or another school's or centre's, is `404`. Lines reference sessions and counts, never students' names or phones.
- The payee is `Sessions.TeacherId` as taught, so a substitute is paid and the regular teacher (`SubstituteFor`) is not (`domains/education/timetables.md`). Only `Held` sessions pay; a cancelled one pays only under the owner's late-cancellation rule (example: cancelled by the school less than 24 hours before start pays 50%), recorded as its own line.
- Money in integer piasters (`backend/data/money.md`); rounding once per line, half-up, by integer arithmetic (`(Rate × Minutes + 30) / 60`), never floats.
- `StatementLines(StatementId, SourceKind: Session | Allocation | Cancellation | Adjustment, SourceId, Basis, RateMinor, Quantity, AmountMinor)` unique `(TenantId, SourceKind, SourceId)`; generation is `INSERT … SELECT … ON CONFLICT DO NOTHING`, so re-running it or overlapping periods never pay twice.

### Standard — adds

- `TeacherRates(TeacherId, ClassId null, Basis: PerSession | PerHour | PerStudentPresent | RevenueShare, RateMinor, ShareBps, ValidFrom, ValidTo)` effective-dated (`backend/data/effective-dating.md`); the rate is the one valid on the session date, a class-specific row beating the teacher default.
- PerHour uses the scheduled minutes of the session (actual minutes for live classes only if the owner says so). PerStudentPresent counts `Present` and `Late` rows (`domains/education/attendance.md`).
- RevenueShare is built from money actually collected: one line per payment allocation to the teacher's session charges or monthly subscriptions (`domains/education/tutoring-centres-groups.md`), amount `(AllocatedMinor × ShareBps + 5000) / 10000`; a refund is a negative allocation and so a negative line in the period it happens. Debt paid next month is paid to the teacher next month.
- Statements: `TeacherStatements(TeacherId, PeriodTo, Status: Draft | Approved | Locked | Paid, TotalMinor)`; generation picks every unpaid source with a date up to `PeriodTo`, so a session marked held after a statement was locked lands on the next one automatically. Regenerating is allowed only while `Draft` (conditional status check), and deletes and rebuilds that draft's lines.
- A held session with no valid rate blocks approval: `409 RATE_MISSING` listing the sessions; never priced at zero silently.
- Corrections after locking (attendance changed, a session found not held) are `Adjustment` lines on the next statement with the delta and a reason, audited (`backend/data/audit-log.md`).
- A negative statement total is carried forward to the next statement, never deducted from the teacher's bank account (same rule as `domains/marketplace/vendor-payouts.md`).
- Payment of a statement goes through `domains/fintech/payouts.md` or the payroll bank file; marking `Paid` is a conditional transition from `Locked`.

### Advanced — adds

- Teacher self-service: statements visible after approval with a dispute button that opens a row for the accountant, never an edit.
- Withholding or income tax on contractor fees from dated rate rows confirmed by the owner's accountant (`domains/accounting/withholding-tax-egypt.md`).
- Results bonuses (pass rate of a group) as separate lines approved by a manager.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Ms. Sara substitutes for Mr. Adel on 5 November | Sara's statement gets the session at Sara's rate; Adel's gets nothing for it |
| Rate rises from 150 to 180 EGP an hour on 1 November; statement covers 25 Oct – 7 Nov | A 90-minute session on 30 October pays 225.00; a 50-minute one on 2 November pays 150.00 |
| Revenue share 70% on 1,000.05 EGP collected | Teacher line 70,004 piasters (half-up of 70,003.5); the centre keeps 30,001 |
| Attendance for 12 October marked on 3 November after October's statement was locked | The session has no line yet, so it is paid on November's statement |
| A paid session turns out to have had 8 students present, not 12, at 10 EGP per student | `Adjustment` line of −40.00 on the next statement with the reason |
| Refund of a student's month after the teacher was paid their share | Negative allocation line on the next statement; a negative total carries forward |
| Teacher opens another teacher's statement, or one from another centre | `404 NOT_FOUND`; the query carries `TenantId` and `TeacherId = self` for teachers |
| Sessions held before rates were entered | Approval refused with `409 RATE_MISSING` listing them until rates exist |
| Data at 100×: 80 teachers, 3,000 sessions and 60,000 allocations a month | One set-based insert per teacher and period through `Sessions (TenantId, TeacherId, SessionDate)` and the allocation index; no loop of queries per session |
| Twice / parallel: "regenerate" and "approve" on the same statement at once | Both lock the statement row; approve moves `Draft → Approved` conditionally; a regenerate after it finds no `Draft` and returns `409 INVALID_TRANSITION` |
| Twice / parallel: the generation job runs twice for overlapping periods | The unique source key lets each session or allocation into one statement only |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function AddSessionLines(Tx: TTx, TenantId: string, StatementId: string, TeacherId: string, PeriodTo: string) {
  return Tx.execute<{ SourceId: string; AmountMinor: string }>(sql`
    INSERT INTO "StatementLines" ("TenantId", "StatementId", "SourceKind", "SourceId", "Basis", "RateMinor", "Quantity", "AmountMinor")
    SELECT S."TenantId", ${StatementId}, 'Session', S."Id", R."Basis", R."RateMinor", Q."Quantity", (R."RateMinor" * Q."Quantity" + Q."Divisor" / 2) / Q."Divisor"
    FROM "Sessions" S
    CROSS JOIN LATERAL (
      SELECT TR."Basis", TR."RateMinor" FROM "TeacherRates" TR
      WHERE TR."TenantId" = S."TenantId" AND TR."TeacherId" = S."TeacherId" AND (TR."ClassId" = S."ClassId" OR TR."ClassId" IS NULL)
        AND TR."Basis" <> 'RevenueShare' AND TR."ValidFrom" <= S."SessionDate" AND (TR."ValidTo" IS NULL OR TR."ValidTo" > S."SessionDate")
      ORDER BY TR."ClassId" IS NULL LIMIT 1) R
    CROSS JOIN LATERAL (
      SELECT CASE R."Basis"
          WHEN 'PerHour' THEN extract(epoch FROM S."EndsAt" - S."StartsAt")::bigint / 60
          WHEN 'PerStudentPresent' THEN (SELECT count(*) FROM "Attendance" A WHERE A."TenantId" = S."TenantId" AND A."SessionId" = S."Id" AND A."Status" IN ('Present', 'Late'))
          ELSE 1 END AS "Quantity",
        CASE R."Basis" WHEN 'PerHour' THEN 60 ELSE 1 END AS "Divisor") Q
    WHERE S."TenantId" = ${TenantId} AND S."TeacherId" = ${TeacherId} AND S."Status" = 'Held' AND S."SessionDate" <= ${PeriodTo}
    ON CONFLICT ("TenantId", "SourceKind", "SourceId") DO NOTHING
    RETURNING "SourceId", "AmountMinor"`)
}
```

The caller locks the statement row, checks it is `Draft`, runs this and the allocation and cancellation inserts, then sets `TotalMinor` from the sum of its lines. The statement was run on PostgreSQL 16: a 90-minute session at 15,000 piasters an hour gives 22,500, a 50-minute one at 18,000 gives 15,000, and a second run inserts nothing. Typechecked against drizzle-orm 0.45. A missing rate drops the session from this insert; the `RATE_MISSING` check is the same query with a `LEFT JOIN` and runs before approval.

Other stacks: the same set-based insert and unique source key; never a script that loops over sessions and adds amounts in code.

## Verify

- [ ] `[M]` Running generation twice, or for two overlapping periods, pays every session once.
- [ ] `[M]` A teacher reading another teacher's statement gets 404.
- [ ] `[S]` A session marked held after its period was locked appears on the next statement.
- [ ] `[S]` A rate change mid-period prices each session by its own date.
- [ ] `[S]` A refund after payout produces a negative line on the next statement.
- [ ] `[A]` A dispute never changes a locked statement.

## Pitfalls

- **Paying from the timetable** → the regular teacher is paid for the substitute's sessions → `Sessions.TeacherId` as taught, `Held` only.
- **Revenue share on amounts due** → the teacher is paid for debts never collected → share of allocations actually received.
- **Editing a paid statement** → the bank transfer no longer matches the records → delta lines on the next one.
- **Statement by date range with no source key** → sessions marked late are never paid, or paid twice → unique `(TenantId, SourceKind, SourceId)`.

## Related

`domains/education/tutoring-centres-groups.md` · `domains/education/timetables.md` · `domains/education/attendance.md` · `domains/hr/daily-part-time-workers.md` · `domains/hr/payroll-runs.md` · `backend/data/effective-dating.md` · `domains/fintech/payouts.md`
