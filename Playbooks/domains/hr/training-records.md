# Training records

- **Situation:** courses and training sessions for employees, attendance and results, certificates with expiry (safety, food hygiene, driving), mandatory training per job, compliance reports, session seats, training cost and a training agreement the employee repays if leaving early, "مين خلص تدريب السلامة", "الشهاده خلصت", "الموظف مشي بعد الكورس اللي دفعناه".
- **Skip when:** the product is a course platform for customers (`domains/education/enrollment.md`, `domains/education/certificates.md`); or training is only an uploaded certificate with an expiry: `domains/hr/employee-documents.md`.
- **Decision:** training is `TrainingCourses` (with validity months when it expires) run as `TrainingSessions` (dates, seats, cost), employees join through `TrainingEnrollments` whose completion and result are recorded once by the trainer or HR, and a completed enrollment of an expiring course yields a dated `Certifications` row; mandatory training is `TrainingRequirements` per position, and compliance is a query (required course with no valid certification as of a date), never a stored flag; a training agreement that makes the employee repay cost when leaving early is a dated `TrainingBonds` row read by the final settlement, pro-rated and capped by the policy the owner's lawyer confirms. Names, codes and reminder offsets are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A list of courses and who attended, with certificate files |
| Standard | Sessions with seats, mandatory training per position, expiry reminders, compliance report, costs |
| Advanced | Training bonds with repayment, external providers and budgets, skills matrix feeding rosters |

## Rules

### Minimum — always, never cut

- `TrainingEnrollments (TenantId, SessionId, EmploymentId, Status, AttendedMinutes, Result, CompletedAt, RecordedBy)` unique `(TenantId, SessionId, EmploymentId)`; statuses `Enrolled → Completed | Failed | NoShow | Withdrawn`.
- Completion is recorded by a conditional update `WHERE "Status" = 'Enrolled'` by a trainer or HR, never by the employee (no `Enrolled` row → `409 ENROLLMENT_NOT_OPEN`); a later correction is audited with a reason (`backend/data/audit-log.md`).
- Certification expiry = completion date + course validity months, computed once in the tenant zone and stored; end-of-month dates clamp (31 Jan + 1 month = 28 or 29 Feb).
- Certificate files go through `backend/files/uploads.md` into private storage, served by short signed URLs after the access check.
- Tenant filter in every query, UPDATE and DELETE; managers see their reports' training, HR by scope; an enrollment or certificate id outside that → `404`. Training costs and bonds are visible to HR only.
- Edge validation: session dates within 2 years, seats 1–1,000, cost a non-negative integer in minor units, attended minutes 0 to the session's duration → else `400 VALIDATION_FAILED`.

### Standard — adds

- Seats: enrolment increments `Sessions.Enrolled` by `UPDATE … SET "Enrolled" = "Enrolled" + 1 WHERE "Enrolled" < "Seats" RETURNING`; no row → `409 SESSION_FULL` (waitlist optional); withdrawing decrements in the same transaction as the status change.
- An employee on approved leave or rostered on another shift during the session is flagged on enrolment, not blocked unless the policy says so.
- Mandatory training: `TrainingRequirements (TenantId, PositionId, CourseId, DueWithinDays)`; a new hire's or transferred employee's due date is the assignment date + `DueWithinDays`; compliance as of a date joins requirements, primary positions (`domains/hr/org-chart-positions.md`) and valid certifications.
- Expiry reminders: daily job inserting `CertificationReminders (TenantId, CertificationId, OffsetDays, ExpiryDate)` with unique `(TenantId, CertificationId, OffsetDays, ExpiryDate)`, notification only when the insert succeeds; renewal by a newer certification stops them.
- Session cost is allocated to attendees for reporting by integer division with the remainder on the last attendee, so the parts sum to the cost.

### Advanced — adds

- `TrainingBonds (TenantId, EmploymentId, EnrollmentId, AmountMinor, BondMonths, SignedAt, FileKey)`: on exit before `CompletedAt + BondMonths`, the repayable amount = amount × unserved months ÷ bond months (whole months, floor, stated), capped by the policy row, written as a deduction line in the settlement; any shortfall is a receivable (`domains/hr/end-of-service.md`). Whether and how much may be recovered is the lawyer's call; the bond file is the evidence.
- Skills from valid certifications feed roster checks (a forklift shift needs a valid licence on the shift date).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Course valid 12 months, completed 29 Feb 2028 | Expires 28 Feb 2029 (clamped), stored as a date |
| Employee fails the assessment | `Failed`, no certification; compliance still missing; a new enrolment is a new session |
| Trainer marks completion twice, or after a no-show was recorded | Second update matches no `Enrolled` row → `409 ENROLLMENT_NOT_OPEN` |
| Employee transferred to a position requiring first aid within 30 days | Due date = transfer date + 30; compliance report shows "due" until then, "overdue" after |
| Certificate renewed before expiry | New certification valid from its completion; old one's reminders stop |
| Employee leaves 8 months into a 24-month bond of 24,000 EGP | Repayable 16,000 by the stated whole-month rule, capped by policy, as a settlement deduction line |
| Manager opens the training record of an employee outside his team, or another tenant's | `404` |
| Session cost 10,000 EGP for 3 attendees | 3,333.33, 3,333.33, 3,333.34 |
| Data at 100×: 20,000 employees, 300,000 certifications, compliance report for the whole company | One query joining requirements, positions and certifications with index `(TenantId, EmploymentId, CourseId, ExpiresOn)`; result keyset-paginated; never a per-employee loop |
| Twice / parallel: 50 employees enrol in the last 3 seats at once | Conditional increment: exactly 3 succeed, the rest get `409 SESSION_FULL` |
| Twice / parallel: the reminder job runs twice | Unique reminder key: one notification per offset |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function Enrol(Ctx: TCtx, SessionId: string, EmploymentId: string) {
  return db.transaction(async (Tx) => {
    await RequireEmploymentInScope(Tx, Ctx, EmploymentId)
    const [Inserted] = await Tx.insert(TrainingEnrollments).values({ TenantId: Ctx.TenantId, SessionId, EmploymentId, Status: "Enrolled" })
      .onConflictDoNothing().returning()
    if (!Inserted) return (await Tx.select().from(TrainingEnrollments).where(and(eq(TrainingEnrollments.TenantId, Ctx.TenantId),
      eq(TrainingEnrollments.SessionId, SessionId), eq(TrainingEnrollments.EmploymentId, EmploymentId))))[0]
    const [Seat] = await Tx.update(TrainingSessions).set({ Enrolled: sql`${TrainingSessions.Enrolled} + 1` })
      .where(and(eq(TrainingSessions.Id, SessionId), eq(TrainingSessions.TenantId, Ctx.TenantId), lt(TrainingSessions.Enrolled, TrainingSessions.Seats)))
      .returning({ Id: TrainingSessions.Id })
    if (!Seat) throw await SessionError(Tx, Ctx.TenantId, SessionId)
    return Inserted
  })
}

export const BondRepayable = (AmountMinor: bigint, BondMonths: bigint, ServedMonths: bigint, CapMinor: bigint) => {
  const Unserved = ServedMonths >= BondMonths ? 0n : BondMonths - ServedMonths
  const Due = (AmountMinor * Unserved) / BondMonths
  return Due < CapMinor ? Due : CapMinor
}
```

A double enrolment returns the existing row without taking a second seat; re-enrolling after `Withdrawn` is a conditional update `Withdrawn → Enrolled` that takes a seat by the same conditional increment. `SessionError` re-reads the session with `TenantId`: missing → `404`, full → `409 SESSION_FULL`; the throw rolls back the inserted enrolment.

## Verify

- [ ] `[M]` An employee cannot mark their own training completed (403 or 404 by the project's convention).
- [ ] `[M]` A manager cannot read training of employees outside their scope (404).
- [ ] `[S]` Parallel enrolment never exceeds the session's seats.
- [ ] `[S]` Compliance as of a past date matches the certifications valid then.
- [ ] `[A]` Bond repayment for 8 of 24 months served equals two thirds of the amount, capped by policy.

## Pitfalls

- **"Compliant" stored as a flag** → stale after expiries and transfers → query as of a date.
- **Seats checked with a count then insert** → overbooked sessions → conditional increment.
- **Bond deducted in full regardless of time served** → disputed and possibly unlawful → pro-rated, capped, lawyer-confirmed rule.

## Related

`domains/hr/employee-documents.md` · `domains/hr/org-chart-positions.md` · `domains/hr/end-of-service.md` · `domains/hr/shift-rosters.md` · `backend/files/uploads.md` · `backend/data/denormalised-counters.md`
