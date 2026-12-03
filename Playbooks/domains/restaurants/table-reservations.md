# Restaurant table reservations

- **Situation:** booking a table (حجز ترابيزة): time slots, party size, which tables fit (2, 4, 6 seats, joined tables), turn time, walk-ins, holding the table, late arrivals and no-shows, deposits for big groups, Ramadan iftar and suhoor slots, "الحجز اتكرر على نفس الترابيزة".
- **Skip when:** generic appointments with one resource per booking: `domains/booking/availability.md` and `domains/booking/double-booking.md` cover it; this file adds only restaurant specifics (party size to table fit, table combinations, turn times, no-show release). Deposits and cancellation fees follow `domains/booking/cancellations.md`.
- **Decision:** a reservation occupies one table or one predefined table combination for `[StartsAt, StartsAt + TurnTime(PartySize))`, and the database rejects overlaps with an exclusion constraint on each assigned table; unassigned online bookings consume a per-slot covers capacity by a conditional counter, and the host assigns tables later. No-shows are released by a job after the grace period. Slot length, turn times, grace and deposit rules the owner states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Phone bookings entered by the host, one table each |
| Standard | Online booking, party-size fit, table combinations, no-show handling |
| Advanced | Several branches, deposits, waitlist, Ramadan peak with hundreds of bookings per evening |

## Rules

### Minimum — always, never cut

- `Tables (BranchId, Code, MinCovers, MaxCovers, Combinable)` and `Reservations (TenantId, BranchId, BusinessDate, PartySize, StartsAt, EndsAt, Status, CustomerPhoneE164, Version)`.
- `ReservationTables (TenantId, ReservationId, TableId, StartsAt, EndsAt, Status)` with `btree_gist` enabled and `EXCLUDE USING gist ("TenantId" WITH =, "TableId" WITH =, tstzrange("StartsAt", "EndsAt", '[)') WITH &&) WHERE ("Status" IN ('Held','Booked','Seated'))` (`domains/booking/double-booking.md`); `Held` (deposit pending, Advanced) occupies the table like a booking.
- A table or combination fits only if `MinCovers <= PartySize <= MaxCovers`; checked on the server at assignment.
- Times are stored as `timestamptz`; slots are defined in `Africa/Cairo` local time (`backend/data/time-zones.md`).
- Every query and update filters `TenantId` and `BranchId`; a host sees only his branch. Input bounds at the edge: `PartySize` 1–50, `TableIds` 1–6 distinct ids, phone normalised to E.164.
- Public online booking is rate limited per phone and per IP and needs a verified phone (OTP) or a deposit, so a script cannot fill the evening's covers with fake bookings.

### Standard — adds

- `TurnTimes (BranchId, MinParty, MaxParty, Minutes)` (default 2 → 90, 4 → 105, 6+ → 150); `EndsAt` is computed on the server, never sent by the client.
- Combinations are predefined rows `TableCombos (BranchId, TableIds[], MinCovers, MaxCovers)`; assigning a combo inserts one `ReservationTables` row per table in one transaction, so the constraint guards each table.
- Online bookings without a table: `SlotCapacity (BranchId, SlotStart, MaxCovers, BookedCovers)` updated with `SET "BookedCovers" = "BookedCovers" + $p WHERE "BookedCovers" + $p <= "MaxCovers"`; no row → `409 SLOT_FULL`. Cancelling decrements it in the same transaction.
- Status: `Booked → Seated → Completed`, `Booked → Cancelled | NoShow`; guarded transitions.
- No-show: a job marks `Booked` reservations `NoShow` when `StartsAt + Grace` (default 15 min) has passed and not seated, frees their tables and slot covers, and records it on the customer.
- Walk-ins are reservations with `Source = 'WalkIn'` and `StartsAt = now()`, so they go through the same constraint.
- Party size change at arrival re-checks the fit; a larger party with no fitting table → the host chooses a combo or `409 NO_TABLE_FITS`.
- One active booking per phone per branch per business date by default: unique `(TenantId, BranchId, CustomerPhoneE164, BusinessDate) WHERE "Status" IN ('Held','Booked','Seated')`, to stop duplicate online bookings. `BusinessDate` is a stored column set on the server from the branch's local date.

### Advanced — adds

- Deposit required for parties above N or for customers with repeated no-shows; booking stays `Held` until paid (`domains/booking/cancellations.md`).
- Waitlist: when a reservation is cancelled or released, the next waitlisted party that fits is offered the table with a short hold.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Party of 7, tables of 4 and 4 combinable | Combo (8 covers) assigned; both tables locked by the constraint |
| Party of 2 asks for a 6-seat table at peak | Rejected by fit rules unless the host overrides with a reason |
| Booking 20:00–21:45 and another on the same table at 21:45 | Allowed: `[)` ranges touch, no overlap |
| Ramadan iftar at sunset 17:12 on that date | Slot start comes from the branch's iftar setting per date, not a fixed 17:00 |
| Booking at 23:30 with a 150-minute turn | Ends 02:00 next day; still one range; reports use the branch business date |
| Customer arrives 20 minutes late, grace 15 | If the no-show job already ran, the booking is `NoShow` and its table freed: the host seats them as a walk-in if a table is free; if not yet, the guarded `Booked → Seated` succeeds and the job later skips it |
| No-show job runs twice | Guarded `WHERE "Status" = 'Booked'`: second run changes nothing; covers decremented once |
| Same phone books 19:00 and 19:30 online | Second is `409 DUPLICATE_BOOKING` by the partial unique index |
| Data at 100×: 200 branches, 50,000 bookings on a Ramadan evening, 300 availability reads/s | Gist index per table range; host lists use index `("TenantId", "BranchId", "BusinessDate", "StartsAt")`; availability reads `SlotCapacity` rows, not bookings |
| Bot submits 500 online bookings with random phones | Phone OTP and per-IP limit stop it before any covers are consumed |
| Twice / parallel: two hosts assign table 12 to different parties for 20:00 | Exclusion constraint: one insert succeeds; the other gets `23P01` → `409 TABLE_TAKEN` (this file's name for the booking playbook's `SLOT_TAKEN`; use the project's code) |

## Example — Standard, Bun + Hono + Drizzle

```ts
const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export async function AssignTables(TenantId: string, ReservationId: string, TableIds: string[]) {
  try {
    return await db.transaction(async (Tx) => {
      const [R] = await Tx.select().from(Reservations)
        .where(and(eq(Reservations.TenantId, TenantId), eq(Reservations.Id, ReservationId), eq(Reservations.Status, "Booked"))).for("update")
      if (!R) throw new AppError("RESERVATION_NOT_BOOKED", 409)
      const Fit = await FindFit(Tx, R.BranchId, TableIds, R.PartySize)
      if (!Fit) throw new AppError("NO_TABLE_FITS", 409)
      await Tx.update(ReservationTables).set({ Status: "Released" })
        .where(and(eq(ReservationTables.TenantId, TenantId), eq(ReservationTables.ReservationId, ReservationId), eq(ReservationTables.Status, "Booked")))
      await Tx.insert(ReservationTables).values(TableIds.map((TableId) => ({ TenantId, ReservationId, TableId, StartsAt: R.StartsAt, EndsAt: R.EndsAt, Status: "Booked" })))
      return R
    })
  } catch (Err) {
    if (PgCode(Err) === "23P01") throw new AppError("TABLE_TAKEN", 409)
    throw Err
  }
}
```

`FindFit` accepts one table whose covers fit, or a predefined combo whose table set equals `TableIds`, always within the reservation's branch.

## Verify

- [ ] `[M]` Two overlapping assignments of one table fail at the database.
- [ ] `[S]` Online bookings stop at the slot's covers capacity under 50 parallel requests.
- [ ] `[S]` The no-show job frees tables and covers once.
- [ ] `[S]` A 7-person party is never put on a single 4-seat table.
- [ ] `[A]` A cancelled table is offered to the first fitting waitlisted party.

## Pitfalls

- **Checking free tables in code, then inserting** → double-booked tables at peak → exclusion constraint.
- **Fixed 2-hour slots for all party sizes** → tables idle or late → turn time by party size.
- **Combos as a fake table row** → its member tables get booked separately → one row per member table.

## Related

`domains/booking/double-booking.md` · `domains/booking/availability.md` · `domains/booking/cancellations.md` · `backend/data/time-zones.md` · `backend/data/concurrency.md` · `domains/messaging/notifications.md`
