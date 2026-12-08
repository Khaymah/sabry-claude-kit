# Group class bookings

- **Situation:** gym or studio group classes (spinning, CrossFit, yoga, Zumba, aerobics للسيدات): a timetable with limited spots, booking opens a few days before, "الكلاس اتملى", waitlist, late cancellation and no-show penalties, coach marks attendance, the gym cancels a class, women-only classes.
- **Skip when:** one-to-one appointments with a trainer (`domains/memberships/training-packages-sessions.md`, `domains/booking/double-booking.md`); school or course enrollment for a term (`domains/education/enrollment.md`).
- **Decision:** each class occurrence is a `ClassSessions` row with `Capacity` and `Booked`; a spot is taken by one conditional `UPDATE … SET "Booked" = "Booked" + 1 WHERE "Booked" < "Capacity"` in the same transaction as the `ClassBookings` insert, which is unique per `(TenantId, SessionId, MemberId)` among live statuses; a full class puts the member on the waitlist, and a freed spot becomes a time-limited offer that holds the spot. Entitlement (membership or credit) is checked at booking, the credit is debited once at attendance. Limits, windows, penalties and codes are defaults when the project has none; the owner's rules win, while the conditional update, the unique index and the tenant filter stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A weekly timetable, spots per class, members book from reception or the app |
| Standard | Booking windows, waitlist with offers, late-cancel and no-show rules, credit-based classes |
| Advanced | Several branches and rooms, spot selection (bike 12), strike-based booking bans, peak-time rushes |

## Rules

### Minimum — always, never cut

- `ClassSessions (TenantId, ClassTypeId, BranchId, CoachId, StartsAt, EndsAt, LocalDate, Capacity, Booked, Status, BookingOpensAt)` with `CHECK ("Booked" BETWEEN 0 AND "Capacity")`; sessions are materialised from the timetable for a rolling horizon (`domains/booking/recurring.md`).
- Partial unique index `ClassBookings (TenantId, SessionId, MemberId) WHERE "Status" IN ('Booked','Waitlisted','Offered','Attended')`; `23505` → `409 ALREADY_BOOKED`, which also rolls back the spot increment.
- The member comes from the session (or the receptionist picks one of the tenant's members); session and member are loaded with `TenantId`; another tenant's session → `404 CLASS_NOT_FOUND`.
- Before taking a spot: `409 BOOKING_NOT_OPEN` before `BookingOpensAt`, `409 CLASS_STARTED` at or after `StartsAt`, `409 NO_ENTITLEMENT` when no membership covers the session's local date (not frozen, class type included in the plan) and no usable `Class` credit exists.
- Cancelling a `Booked` or `Offered` booking decrements `Booked` by one in the same transaction as its status change (`WHERE "Status" IN ('Booked','Offered')`), so a double cancel frees one spot.
- Restrictions the owner sets on the class type (women only, minimum age, level) are checked against the member's stored profile at booking.

### Standard — adds

- Per-member limits (default 5 future bookings, no two classes overlapping) are checked after locking the member row (`SELECT … FOR UPDATE`), so two parallel bookings by one member cannot both pass.
- Waitlist order is `WaitlistAt`, then `Id`. A freed spot moves the first waitlisted booking to `Offered` with `OfferExpiresAt` (default 30 minutes, never past `StartsAt`) and keeps the spot counted; accept → `Booked`; expiry job moves it to `Expired` and offers the next (`domains/booking/waitlists.md`). Within 2 hours of the start the owner may auto-promote instead.
- Cancel after the cutoff (default 2 hours before `StartsAt`) is `LateCancelled`: the spot is freed and the policy applies (one `LateCancel` credit debit for credit members, a strike for unlimited members).
- Attendance: a gate check-in or the coach's roll call sets `Attended`; credit members are debited then, keyed by the booking id (`domains/memberships/session-credit-packages.md`). 30 minutes after `EndsAt` a job sets remaining `Booked` rows to `NoShow` with a guarded update and applies the no-show policy once.
- The gym cancelling a session cancels every live booking, reverses any credit already taken, sets `Booked = 0` and notifies members, all keyed so a rerun does nothing twice.
- Lowering `Capacity` below `Booked` is refused with `409 CAPACITY_BELOW_BOOKED`; staff cancel bookings explicitly first.

### Advanced — adds

- Spot selection (bike or mat number) adds a unique `(TenantId, SessionId, SpotNo)` among live bookings.
- Strikes: 3 no-shows in 30 days block booking for 7 days; the block is a dated row, lifted by a manager with a reason.
- Booking-window rushes (popular class opens at 08:00): the single conditional update holds; add a rate limit per member and a short-lived cache of the timetable, never a queue in application memory.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 20 spots, 60 members press "book" at 08:00:00 | 20 `Booked`, 40 `Waitlisted` in `WaitlistAt` order; `Booked` ends at 20, never 21 |
| Same member double-taps "book" | One booking; the second insert hits the unique index → `409 ALREADY_BOOKED` and its increment rolls back |
| Class on 20 March, membership ends 15 March | `409 NO_ENTITLEMENT`, unless a renewal covering 20 March is paid |
| Membership frozen on the class date | `409 NO_ENTITLEMENT`; booking for a date after the freeze is allowed |
| Cancel 3 hours before (cutoff 2 hours) | `Cancelled`, spot freed, no penalty; first waitlisted member gets an offer |
| Cancel 30 minutes before | `LateCancelled`, spot freed, one `LateCancel` debit or one strike per the policy |
| Offer made 20 minutes before the class with a 30-minute offer | `OfferExpiresAt` = `StartsAt` (capped), not 10 minutes after it; an unaccepted offer expires at the start and the spot stays empty |
| Gym cancels the 19:00 class | All live bookings `Cancelled`, credits reversed once each, one notification per member even if the job reruns |
| Member books two classes at 18:00 in different rooms | `409 CLASS_OVERLAP` from the check under the member lock |
| Another tenant's session id or member id | `404 CLASS_NOT_FOUND` / `404 MEMBER_NOT_FOUND`, nothing incremented |
| Data at 100×: 50 branches, 4,000 sessions a week, 200 bookings per second at 08:00 | Each booking is one row lock on its session for one statement; timetable reads use index `(TenantId, BranchId, StartsAt)` and a 10-second cache; the waitlist reads `(SessionId, WaitlistAt) WHERE "Status" = 'Waitlisted'` |
| Twice / parallel: two cancels of one booking free the same spot | Guarded `UPDATE … WHERE "Status" IN ('Booked','Offered')` passes once; `Booked` drops by one |

## Example — Standard, Bun + Hono + Drizzle

```ts
const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export async function BookClass(TenantId: string, MemberId: string, SessionId: string, Now: Date) {
  try {
    return await db.transaction(async (Tx) => {
      const [Member] = await Tx.select({ Id: Members.Id }).from(Members)
        .where(and(eq(Members.TenantId, TenantId), eq(Members.Id, MemberId))).for("update")
      if (!Member) throw new AppError("MEMBER_NOT_FOUND", 404)
      const [S] = await Tx.select({ ClassTypeId: ClassSessions.ClassTypeId, LocalDate: ClassSessions.LocalDate, StartsAt: ClassSessions.StartsAt, BookingOpensAt: ClassSessions.BookingOpensAt })
        .from(ClassSessions).where(and(eq(ClassSessions.TenantId, TenantId), eq(ClassSessions.Id, SessionId), eq(ClassSessions.Status, "Scheduled")))
      if (!S) throw new AppError("CLASS_NOT_FOUND", 404)
      if (S.BookingOpensAt > Now) throw new AppError("BOOKING_NOT_OPEN", 409)
      if (S.StartsAt <= Now) throw new AppError("CLASS_STARTED", 409)
      const Kind = await Entitlement(Tx, TenantId, MemberId, S.ClassTypeId, S.LocalDate)
      if (!Kind) throw new AppError("NO_ENTITLEMENT", 409)
      const [Live] = await Tx.select({ N: count() }).from(ClassBookings)
        .innerJoin(ClassSessions, eq(ClassSessions.Id, ClassBookings.SessionId))
        .where(and(eq(ClassBookings.TenantId, TenantId), eq(ClassBookings.MemberId, MemberId), inArray(ClassBookings.Status, ["Booked", "Offered", "Waitlisted"]), gt(ClassSessions.StartsAt, Now)))
      if (Live.N >= 5) throw new AppError("BOOKING_LIMIT_REACHED", 409)
      const Seat = await Tx.update(ClassSessions).set({ Booked: sql`${ClassSessions.Booked} + 1` })
        .where(and(eq(ClassSessions.TenantId, TenantId), eq(ClassSessions.Id, SessionId), eq(ClassSessions.Status, "Scheduled"), lt(ClassSessions.Booked, ClassSessions.Capacity)))
        .returning({ Id: ClassSessions.Id })
      const [Booking] = await Tx.insert(ClassBookings).values({
        TenantId, SessionId, MemberId, Entitlement: Kind, Status: Seat.length ? "Booked" : "Waitlisted", WaitlistAt: Seat.length ? null : Now,
      }).returning()
      return Booking
    })
  } catch (Err) {
    if (PgCode(Err) === "23505") throw new AppError("ALREADY_BOOKED", 409)
    throw Err
  }
}
```

`Entitlement` returns `"Membership"`, `"Credit"` or `null` from the membership covering `LocalDate` (dates, freezes) or a usable `Class` pack, without debiting. The overlap check (`CLASS_OVERLAP`) sits beside the limit count under the same member lock. `PgCode` reads the SQLSTATE from `cause`, because drizzle-orm 0.44+ wraps driver errors in `DrizzleQueryError` (a bare `Err.code` check never matches). Typechecked against drizzle-orm 0.45 (`tsc --strict`). Run against PostgreSQL 16: six members and one double tap on a 3-spot class gave 3 `Booked`, 3 `Waitlisted`, one `ALREADY_BOOKED` and `Booked = 3`.

Other stacks: the same conditional increment and unique index; an ORM `update … where booked < capacity` with the affected-row count.

## Verify

- [ ] `[M]` 30 parallel bookings for 10 spots: 10 `Booked`, 20 `Waitlisted`, `Booked = 10`.
- [ ] `[M]` A member of tenant B cannot book tenant A's session (`404`).
- [ ] `[S]` Cancel twice in parallel: `Booked` drops by one; one offer goes out.
- [ ] `[S]` No-show job run twice applies one penalty per booking.
- [ ] `[A]` A member with 3 no-shows in 30 days gets `409` on booking until the block ends.

## Pitfalls

- **`SELECT COUNT(*)` of bookings then insert** → 21 people in a 20-spot class → conditional increment on the session row.
- **Debiting the credit at booking and forgetting to return it on cancel** → "my credit disappeared" → debit at attendance, penalties as their own keyed rows.
- **Waitlist "notify everyone" when a spot frees** → three people race for one spot → offer that holds the spot for one member.
- **Session times stored as local strings** → Ramadan or DST schedules shift by an hour → `StartsAt` UTC plus `LocalDate`.

## Related

`domains/memberships/session-credit-packages.md` · `domains/memberships/access-check-in.md` · `domains/memberships/plans-freezes.md` · `domains/booking/waitlists.md` · `domains/booking/recurring.md` · `backend/data/concurrency.md`
