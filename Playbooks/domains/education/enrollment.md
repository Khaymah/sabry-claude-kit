# Enrollment

- **Situation:** registering students in a course, class or section (تسجيل في كورس/فصل), limited seats, "the class is full", waiting list (قائمة انتظار), two students taking the last seat, prerequisites, dropping a course, seats held while paying.
- **Skip when:** classes have no seat limit and no waitlist; a unique `(TenantId, StudentId, ClassId)` is the whole feature.
- **Decision:** an enrollment is a row with a unique `(TenantId, ClassId, StudentId)` among active statuses, and a seat is taken by one atomic conditional increment of `Enrolled` (plus `Held`) against `Capacity` on the class row; when a seat frees, the next waitlisted student by position gets a time-limited offer, never an automatic enrollment they did not confirm. Statuses, hold and offer times and codes the owner stated or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Admin enrolls students, seat limit enforced |
| Standard | Self-registration, waitlist with offers, drop deadlines, paid enrollment holding a seat |
| Advanced | Registration opening at a set time with hundreds at once, priority groups, prerequisites and time-conflict checks across classes |

## Rules

### Minimum — always, never cut

- Every query filters by `TenantId` (school or academy) and the student is resolved from the session or the caller's permitted scope, never trusted from the body (a parent enrolling a child goes through `domains/education/parent-portal.md`).
- Seat taken with `UPDATE "Classes" SET "Taken" = "Taken" + 1 WHERE "Id" = $1 AND "Taken" < "Capacity" RETURNING`, in the same transaction as the enrollment insert; no row → 409 `CLASS_FULL` (`backend/data/concurrency.md`). `CHECK ("Taken" <= "Capacity")` is not used because capacity may later be lowered; see the edge case.
- A partial unique index on `(TenantId, ClassId, StudentId) WHERE "Status" IN ('Held', 'Enrolled', 'Waitlisted', 'Offered')` stops double enrollment and a student waiting for a class they already hold.
- Dropping is a conditional status change that decrements `Taken` in the same transaction. A student or parent drops only their own enrollment: the student condition is in the `WHERE`, and a foreign or unknown id → 404.

### Standard — adds

- Statuses: `Held → Enrolled`, `Enrolled → Dropped`, `Held → Expired`, `Waitlisted → Offered → Enrolled | Declined | OfferExpired`. A held seat counts in `Taken`; expiry frees it (same mechanics as holds in `domains/booking/double-booking.md`, default 15 minutes for payment).
- Waitlist: rows with `Status = 'Waitlisted'` and `Position` from a counter on the class (`NextWaitlistPos`), unique `(TenantId, ClassId, Position)`. Joining when the class is not full → 409 `CLASS_NOT_FULL` (enroll instead).
- When a seat frees (drop, expiry, capacity increase), in the same transaction: pick the lowest-position `Waitlisted` row `FOR UPDATE SKIP LOCKED`, set it `Offered` with `OfferExpiresAt` (default 24 h), and keep the seat counted in `Taken` for the offer. Notify by a job.
- Accepting an offer is `UPDATE … WHERE "Status" = 'Offered' AND "OfferExpiresAt" > now()`; expiry releases the seat and offers it to the next.
- Drop deadline per term: after it, drop is refused (409 `DROP_DEADLINE_PASSED`) or becomes `Withdrawn` (fees through `domains/education/fees-installments.md`), per the owner's rule.

### Advanced — adds

- Registration windows by group (seniors first) checked on the server against `Now` in `Africa/Cairo`.
- Prerequisite check (passed course X) and timetable conflict check (`domains/education/timetables.md`) in the enrollment transaction.
- High contention at opening time: idempotency keys, rate limit per student, and the atomic counter; no pre-reading of availability in the write path.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two students submit for the last seat at the same millisecond | One conditional increment returns a row; the other gets 409 `CLASS_FULL` and may join the waitlist |
| The same student submits twice (double tap, two devices) | Partial unique index rejects the second; the API returns the existing enrollment (200) or 409, one choice, tested |
| Capacity lowered from 30 to 25 with 28 enrolled | Allowed by the admin with a warning; nobody is removed; drops decrement `Taken` without offering a seat, and new enrollments and offers resume only once `Taken < Capacity` |
| Capacity raised by 3 with 5 waitlisted | Three offers created in one transaction, positions 1–3 |
| Offer expires at 14:00, student accepts at 14:00:01 | 409 `OFFER_EXPIRED`; the seat already moved to the next position |
| Held seat for payment, payment confirmed after the hold expired and the seat was re-taken | Not enrolled; payment refunded or the student offered the waitlist, never over capacity |
| Student drops after the deadline | 409 `DROP_DEADLINE_PASSED`, or `Withdrawn` with fee rules, per the owner's setting |
| Old enrollments created before `Taken` existed | Migration sets `Taken` from counted active rows, in one statement per class, before the counter is used |
| Student enrolled in another tenant's class id | 404 through the tenant filter |
| Student posts a drop for another student's enrollment id in the same school | `404 NOT_FOUND`; the update carries `StudentId = $self` for non-staff, so nothing changes and no seat moves |
| Data at 100×: 5,000 students hit "register" at 09:00 on 40 classes (about 500 requests/s for 10 s) | One `UPDATE … RETURNING` by primary key per request on a single class row, held for milliseconds; no availability read before it; p95 measured in a load test; contention per class, not per table |
| Twice / parallel: a drop and the waitlist offer job act on the same seat | The drop's transaction creates the offer itself under the class row lock; the job only handles expiries, so the seat is offered once |

## Example — Standard, Bun + Hono + Drizzle

```ts
const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export async function Enroll(Ctx: TCtx, ClassId: string, StudentId: string) {
  try {
    return await db.transaction(async (Tx) => {
      const [Seat] = await Tx.update(Classes).set({ Taken: sql`${Classes.Taken} + 1` })
        .where(and(eq(Classes.TenantId, Ctx.TenantId), eq(Classes.Id, ClassId), lt(Classes.Taken, Classes.Capacity), eq(Classes.IsOpen, true)))
        .returning({ Id: Classes.Id })
      if (!Seat) throw new AppError("CLASS_FULL", 409)
      const [Row] = await Tx.insert(Enrollments).values({ TenantId: Ctx.TenantId, ClassId, StudentId, Status: "Enrolled", EnrolledBy: Ctx.UserId }).returning()
      return Row
    })
  } catch (Err) {
    if (PgCode(Err) === "23505") throw new AppError("ALREADY_ENROLLED", 409)
    throw Err
  }
}

export async function Drop(Ctx: TCtx, EnrollmentId: string) {
  return db.transaction(async (Tx) => {
    const [Row] = await Tx.update(Enrollments).set({ Status: "Dropped", DroppedAt: sql`now()` })
      .where(and(eq(Enrollments.TenantId, Ctx.TenantId), eq(Enrollments.Id, EnrollmentId), eq(Enrollments.Status, "Enrolled"), Ctx.IsStaff ? undefined : eq(Enrollments.StudentId, Ctx.StudentId)))
      .returning()
    if (!Row) {
      const [Seen] = await Tx.select({ Id: Enrollments.Id }).from(Enrollments)
        .where(and(eq(Enrollments.TenantId, Ctx.TenantId), eq(Enrollments.Id, EnrollmentId), Ctx.IsStaff ? undefined : eq(Enrollments.StudentId, Ctx.StudentId)))
      throw Seen ? new AppError("ENROLLMENT_STATE", 409) : new AppError("NOT_FOUND", 404)
    }
    const [Cls] = await Tx.select({ Taken: Classes.Taken, Capacity: Classes.Capacity }).from(Classes)
      .where(and(eq(Classes.TenantId, Ctx.TenantId), eq(Classes.Id, Row.ClassId))).for("update")
    const [Next] = Cls.Taken <= Cls.Capacity ? await Tx.select().from(Enrollments)
      .where(and(eq(Enrollments.TenantId, Ctx.TenantId), eq(Enrollments.ClassId, Row.ClassId), eq(Enrollments.Status, "Waitlisted")))
      .orderBy(Enrollments.Position).limit(1).for("update", { skipLocked: true }) : []
    if (Next) {
      await Tx.update(Enrollments).set({ Status: "Offered", OfferExpiresAt: sql`now() + interval '24 hours'` })
        .where(and(eq(Enrollments.TenantId, Ctx.TenantId), eq(Enrollments.Id, Next.Id)))
      await Enqueue(Tx, Ctx.TenantId, "NotifyOffer", { EnrollmentId: Next.Id }, `Offer:${Next.Id}`)
    } else {
      await Tx.update(Classes).set({ Taken: sql`${Classes.Taken} - 1` }).where(and(eq(Classes.TenantId, Ctx.TenantId), eq(Classes.Id, Row.ClassId)))
    }
    return Row
  })
}
```

The seat passes from the dropped student to the offered one without leaving `Taken`, so nobody else can grab it in between. When capacity was lowered below `Taken`, the freed seat is not offered: `Taken` drops by one instead.

Other stacks: Prisma `updateMany` with `Taken < Capacity` and check `count`; same transaction for the insert.

## Verify

- [ ] `[M]` Thirty parallel enrollments in a class with 10 seats → 10 rows, `Taken = 10`, 20 × 409.
- [ ] `[M]` One student enrolling twice in parallel → one active row.
- [ ] `[S]` A drop creates exactly one offer for position 1; `Taken` unchanged.
- [ ] `[S]` An expired offer moves to the next student and the seat is never double-offered.
- [ ] `[A]` Enrollment outside the student's registration window returns 409.

## Pitfalls

- **`COUNT(*)` of enrollments, then insert** → over-enrollment at opening time → conditional increment.
- **Auto-enrolling the next waitlisted student** → students billed for classes they no longer want → offer with expiry.
- **Releasing the seat, then offering it** → someone outside the waitlist takes it in the gap → hand it over in one transaction.

## Related

`backend/data/concurrency.md` · `domains/booking/double-booking.md` · `domains/education/fees-installments.md` · `domains/education/timetables.md` · `domains/education/parent-portal.md` · `backend/reliability/idempotency.md`
