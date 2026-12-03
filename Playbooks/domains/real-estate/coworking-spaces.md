# Coworking spaces

- **Situation:** running coworking or serviced offices (مساحات عمل مشتركة): hot desks with daily capacity, dedicated desks and private offices assigned for months, meeting rooms booked by the hour against monthly credits with overage, day passes, member companies with a number of seats, access cards that must stop working when the membership ends; "الاوضة اتحجزت مرتين", "الرصيد بتاع الساعات خلص".
- **Skip when:** long office leases with no shared services (`domains/real-estate/rent-collection.md`); generic appointment booking with staff (`domains/booking/availability.md`).
- **Decision:** desks, offices and rooms are resources protected by database exclusion constraints (date ranges for assignments, time ranges for room bookings), hot-desk days by a guarded counter per location and day; meeting-room credits are an append-only ledger per membership and period (grant, use, refund, expire) whose balance is read with the membership row locked, so a booking uses credits first and bills the rest as overage at the rate snapshotted on the membership; access is revoked through the outbox when a membership ends. Plans, credit periods, cancellation windows, buffers and codes the owner states win over these defaults; the constraints, integer minutes and money, and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One location, memberships and room bookings by staff |
| Standard | Member app booking, monthly credits and overage, hot-desk capacity, company seats, access revocation |
| Advanced | Many locations with cross-location credits, access-control integration, dynamic room pricing |

## Rules

### Minimum — always, never cut

- `Spaces (TenantId, LocationId, Kind, Code, Capacity, Status)`; `Kind` in `HotDeskArea`, `DedicatedDesk`, `PrivateOffice`, `MeetingRoom`.
- `Memberships (TenantId, CompanyId, PlanId, LocationId, StartDate, EndDate, Seats, CreditMinutesPerPeriod, OverageRateMinorPerHour, PriceMinor, Status, Version)`; plan values are snapshotted on the membership, so a plan price change never alters an existing one.
- Desk and office assignments: `SpaceAssignments (TenantId, SpaceId, MembershipId, During daterange)` with `EXCLUDE USING gist ("TenantId" WITH =, "SpaceId" WITH =, "During" WITH &&)` (`btree_gist` enabled); a clash is `409 SPACE_ASSIGNED`.
- Room bookings: `RoomBookings (TenantId, SpaceId, MembershipId, MemberId, During tstzrange, Status)` with an exclusion constraint on `("TenantId", "SpaceId", "During")` `WHERE ("Status" = 'Active')`, half-open `[)` ranges; `23P01` → `409 ROOM_TAKEN` (`domains/booking/double-booking.md`).
- Bookings start on 15- or 30-minute boundaries (owner's grid), last 15 minutes to 8 hours, at most 90 days ahead, and end before the membership's `EndDate`; else `400 VALIDATION_FAILED` or `409 MEMBERSHIP_ENDS_BEFORE`.
- Every query filters `TenantId`; a member sees his company's bookings and only free/busy for others.

### Standard — adds

- `CreditLedger (TenantId, MembershipId, PeriodStart date, Kind, Minutes, BookingId)`; `Kind` in `Grant`, `Use`, `Refund`, `Expire`; unique `(TenantId, MembershipId, PeriodStart, Kind) WHERE "Kind" IN ('Grant','Expire')`. A job grants at each period start (Cairo date) and expires the unused balance at its end; credits do not roll over unless the plan says so.
- Booking in one transaction: lock the membership row, insert the booking (the constraint decides the slot), read the period balance, write `Use` for `min(balance, minutes)`, and an overage charge row for the rest at `OverageRateMinorPerHour × minutes ÷ 60`, rounded half-up once.
- Cancellation at least the window (default 24 h) before start writes a `Refund` of the used minutes and voids the overage row; later cancellations and no-shows keep both.
- Hot desks: `HotDeskDays (TenantId, LocationId, Day, Used, Capacity)`; check-in or a day pass is `UPDATE … SET "Used" = "Used" + 1 WHERE "Used" < "Capacity" RETURNING`; no row → `409 HOT_DESK_FULL`. One check-in per member per day: the `HotDeskCheckIns (TenantId, MemberId, Day)` row is inserted first with `ON CONFLICT DO NOTHING`, and the counter moves only when that insert returned a row, so re-scanning the card is a no-op.
- Company seats: adding a member locks the membership and counts active members; above `Seats` → `409 NO_SEATS` (`domains/saas/seats-licensing.md`).
- Billing monthly in advance with a prorated first month (`domains/billing/proration.md`, `domains/billing/subscriptions.md`); the security deposit is a liability; overage from the previous month is added to the next invoice. VAT on these services is a dated rate row confirmed with the owner's accountant.
- Ending or suspending a membership writes an outbox row that revokes access cards at the end of the last Cairo day (`architecture/events-side-effects.md`); future bookings after the end date are cancelled with a notice.

### Advanced — adds

- Credits usable across locations are converted at each location's rate table, snapshotted on the `Use` row.
- Room prices by peak hours are dated rows; the booking stores the price it used.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two members book Room A 10:00–11:00 at the same moment | One commits; the other gets `409 ROOM_TAKEN` (`23P01` read with `PgCode`) with free slots nearby |
| Bookings 10:00–10:45 and 10:45–11:30 | Both accepted (`[)` ranges); a configured buffer would be added to the stored range |
| Member with 120 credit minutes books 180 minutes at 300.00/hour overage | `Use` 120 minutes; overage 60 minutes = 300.00 on the next invoice |
| Cancelled 2 hours before start with a 24-hour window | No refund of credits or overage |
| 40 minutes unused at period end | `Expire` row of 40; the new period starts from the new grant only |
| Hot-desk area of 40 with 40 checked in, a 41st scans | `409 HOT_DESK_FULL` |
| Dedicated desk assigned Jan–Jun, another membership asks Jun 15–Dec | `409 SPACE_ASSIGNED` |
| Company with 5 seats adds a sixth member | `409 NO_SEATS` |
| Booking 9 hours long or 6 months ahead | `400 VALIDATION_FAILED` |
| Member passes a room id of another tenant or a non-room space | `404 SPACE_NOT_FOUND` before any insert; no booking, no busy information |
| Member of company A requests company B's booking details | `404 BOOKING_NOT_FOUND`; only busy blocks are visible |
| Data at 100×: 30 locations, 1,200 rooms, a day's availability grid | GiST index on `("SpaceId", "During")` from the constraint; one query per location and day returns busy ranges |
| Twice / parallel: the same member double-taps "book" | Idempotency key returns the first booking; without one the second hits the constraint against the first and gets `409 ROOM_TAKEN`, with credits used once |
| Twice / parallel: the grant job runs twice | Unique grant per membership and period: one grant |

## Example — Standard, Bun + Hono + Drizzle

```ts
const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export async function BookRoom(TenantId: string, MemberId: string, MembershipId: string, SpaceId: string, Start: Date, End: Date, PeriodStart: string) {
  const Minutes = BigInt(Math.round((End.getTime() - Start.getTime()) / 60_000))
  return db.transaction(async (Tx) => {
    const [M] = await Tx.select().from(Memberships)
      .where(and(eq(Memberships.TenantId, TenantId), eq(Memberships.Id, MembershipId), eq(Memberships.Status, "Active"))).for("update")
    if (!M) throw new AppError("MEMBERSHIP_NOT_FOUND", 404)
    const [Room] = await Tx.select({ Id: Spaces.Id }).from(Spaces)
      .where(and(eq(Spaces.TenantId, TenantId), eq(Spaces.Id, SpaceId), eq(Spaces.Kind, "MeetingRoom"), eq(Spaces.Status, "Active")))
    if (!Room) throw new AppError("SPACE_NOT_FOUND", 404)
    const Booking = await Tx.insert(RoomBookings)
      .values({ TenantId, SpaceId, MembershipId, MemberId, During: sql`tstzrange(${Start.toISOString()}::timestamptz, ${End.toISOString()}::timestamptz, '[)')`, Status: "Active" })
      .returning({ Id: RoomBookings.Id })
      .catch((Err: unknown) => {
        if (PgCode(Err) === "23P01") throw new AppError("ROOM_TAKEN", 409)
        throw Err
      })
    const BookingId = Booking[0].Id
    const [Bal] = await Tx.select({ Minutes: sql<string>`coalesce(sum(CASE WHEN ${CreditLedger.Kind} IN ('Grant','Refund') THEN ${CreditLedger.Minutes} ELSE -${CreditLedger.Minutes} END), 0)` })
      .from(CreditLedger).where(and(eq(CreditLedger.TenantId, TenantId), eq(CreditLedger.MembershipId, MembershipId), eq(CreditLedger.PeriodStart, PeriodStart)))
    const Available = BigInt(Bal?.Minutes ?? "0")
    const FromCredits = Available > 0n ? (Available < Minutes ? Available : Minutes) : 0n
    if (FromCredits > 0n) await Tx.insert(CreditLedger).values({ TenantId, MembershipId, PeriodStart, Kind: "Use", Minutes: FromCredits, BookingId })
    const Over = Minutes - FromCredits
    if (Over > 0n) await Tx.insert(OverageCharges).values({ TenantId, MembershipId, BookingId, Minutes: Over, AmountMinor: (Over * M.OverageRateMinorPerHour + 30n) / 60n })
    return { BookingId, FromCredits, Over }
  })
}
```

The route validates the slot grid, length, horizon and membership end date before calling, and passes the Cairo credit period that contains `Start`. A thrown `ROOM_TAKEN` rolls back the whole transaction; the membership lock serialises two bookings of the same membership, so both cannot spend the same credits. The `23P01` code sits on `Err.cause` with recent Drizzle versions and on `Err` with older drivers.

## Verify

- [ ] `[M]` Overlapping room bookings and desk assignments fail at the database.
- [ ] `[S]` 10 parallel bookings by one membership never use more credits than granted.
- [ ] `[S]` A cancellation inside the window keeps credits used; outside it refunds them exactly.
- [ ] `[S]` Hot-desk check-ins never exceed capacity under 100 parallel scans.
- [ ] `[A]` Ending a membership revokes its cards at the end of the last day, once.

## Pitfalls

- **Credit balance as a column decremented in app code** → two bookings spend the same minutes → ledger read under the membership lock.
- **Availability check, then insert** → double-booked rooms → exclusion constraint decides.
- **Access cards revoked by hand** → ex-members still enter → outbox on membership end.

## Related

`domains/booking/double-booking.md` · `domains/booking/availability.md` · `domains/billing/subscriptions.md` · `domains/billing/proration.md` · `domains/saas/seats-licensing.md` · `architecture/events-side-effects.md` · `backend/data/concurrency.md`