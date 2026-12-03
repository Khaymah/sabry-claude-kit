# Hotel check-in, room assignment and check-out

- **Situation:** front desk (الاستقبال): today's arrivals and departures, assigning a room number, room not ready yet, early check-in or late check-out, room move or upgrade, deposit or card pre-authorisation, key cards, check-out with an open balance, early departure, "الاوضة اتسكنت مرتين", express check-out.
- **Skip when:** self-check-in kiosks of a PMS we only integrate with. Guest IDs at check-in: `domains/hospitality/guest-registration-id.md`; the bill: `domains/hospitality/reservations-folio.md`; room cleanliness: `domains/hospitality/housekeeping.md`.
- **Decision:** a specific room is held by a `RoomAssignments` row over `daterange(FromDate, ToDate, '[)')` that a PostgreSQL exclusion constraint keeps from overlapping, check-in is one guarded transition allowed only on the arrival business date with a ready room, complete registration and the guarantee the policy asks for, and check-out is a guarded transition that locks every folio window of the stay and requires each balance to be zero (or moved to an approved direct-bill account). Readiness rules, deposit amounts and codes the owner or project already uses win; the constraint, the guarded transitions and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Small hotel, receptionist assigns rooms by hand, cash or card at check-out |
| Standard | Pre-assignment, deposits or pre-authorisation, room moves, key cards, company billing |
| Advanced | Resorts with hundreds of arrivals a morning, mobile or kiosk check-in, automatic room assignment |

## Rules

### Minimum — always, never cut

- `RoomAssignments (TenantId, ReservationId, RoomId, FromDate, ToDate, Status)` with `EXCLUDE USING gist ("TenantId" WITH =, "RoomId" WITH =, daterange("FromDate", "ToDate", '[)') WITH &&) WHERE ("Status" IN ('Assigned','InHouse','OutOfOrder'))`, which needs `btree_gist` (`domains/booking/double-booking.md`). `ReservationId` is null on `OutOfOrder` rows (`domains/hospitality/housekeeping.md`), so one constraint keeps guests out of broken rooms too. SQLSTATE `23P01` → `409 ROOM_UNAVAILABLE`.
- The room's type must equal the reservation's type, or the change is an upgrade that moves inventory (take the new type's nights, release the old) in the same transaction.
- Check-in only when `Arrival = Property.BusinessDate` (`409 ARRIVAL_NOT_TODAY` otherwise; an earlier arrival is a date change through the reservation), from `Confirmed` by `UPDATE … WHERE "Status" = 'Confirmed'`.
- The room must be `Clean` or `Inspected` (property setting) and not out of order → else `409 ROOM_NOT_READY`; the guest can be checked in to the reservation later or moved to a ready room.
- Every adult has a registered, valid ID before check-in (`domains/hospitality/guest-registration-id.md`) → else `409 GUEST_REGISTRATION_INCOMPLETE`.
- Check-out locks all the reservation's folios in id order, requires each `BalanceMinor = 0` (`409 FOLIO_BALANCE_NOT_ZERO { Windows }`), closes them, sets the reservation `CheckedOut` and the room `Dirty`, in one transaction.
- Every query filters `TenantId` and the user's properties; another tenant's reservation or room → `404`.

### Standard — adds

- Guarantee at check-in from the rate plan: card pre-authorisation or cash deposit of `NightsLeft × NightlyRate + IncidentalsPerNight × Nights` (property settings). The gateway hold runs before the transaction with an idempotency key (`domains/payments-egypt/gateway-checkout.md`); the check-in transaction stores its reference; if the transaction fails, a job voids the hold.
- Key cards are encoded after commit through the outbox (`architecture/events-side-effects.md`); check-out and room moves enqueue a revoke. The key system never decides who is in-house.
- Room move is one `UPDATE` of `RoomId` on the in-house assignment row (the constraint checks the new room); the old room becomes `Dirty`. Never end one assignment and insert another in separate transactions.
- Early departure: release nights `[BusinessDate, Departure)` by relative decrement, set `Departure` to the business date, post the fee from `PolicySnapshot` as a charge.
- Checking out while the business date is still D but the calendar is already D+1 (before night audit): night D was used, so post its room charge at check-out with the same `('Night', ReservationNightId)` source key night audit uses, which then skips it.
- Late check-out and early check-in fees are charges by rule (e.g. until 18:00 half a night), posted by the receptionist from a list, not typed amounts.
- Direct bill: a window whose payer has an approved company account is settled by a `CityLedger` credit line and an open receivable (`domains/accounting/accounts-receivable.md`).
- Arrivals and departures lists query `(TenantId, PropertyId, Arrival, Status)` and `(TenantId, PropertyId, Departure, Status)`; they show masked guest data only.

### Advanced — adds

- Automatic assignment the evening before: pick ready-tomorrow rooms by preferences (floor, connecting, view) and insert assignments in one batch; a conflict skips that reservation and lists it for a human.
- Mobile check-in collects ID and guarantee before arrival; the transition itself still runs only on the arrival business date with a ready room.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two receptionists put two reservations in room 305 at once | One assignment commits; the other gets `23P01` (read with `PgCode`) → `409 ROOM_UNAVAILABLE`; the desk picks another ready room of the type |
| Guest arrives 03:00 for a reservation arriving "today", night audit not run yet | Business date is still yesterday: `409 ARRIVAL_NOT_TODAY`; the desk either moves the arrival to the business date (an extra night, if available and accepted) or waits for audit |
| Room 210 still `Dirty` at 14:00 | `409 ROOM_NOT_READY`; the desk assigns another clean room of the type or waits; housekeeping sees the room flagged as an arrival priority |
| A POS charge arrives during check-out | Both lock the folio: either the charge lands first (balance not zero → the cashier settles it) or check-out closes first (charge → `409 FOLIO_CLOSED`, handled as a late charge) |
| Check-out with 1,240.00 open on window 2 (guest extras) | `409 FOLIO_BALANCE_NOT_ZERO { Windows: [2] }`; nothing closed |
| Pre-authorisation succeeded, check-in transaction failed | Reservation stays `Confirmed`; a job voids the hold by its stored reference |
| Upgrade from Standard to Suite on a night the Suite type is full | `409 ROOM_TYPE_SOLD_OUT`; the original assignment and inventory are unchanged |
| Staff posts a check-in for another tenant's reservation id, or `RoomId` of another property | `404 RESERVATION_NOT_FOUND` / `404 ROOM_NOT_FOUND`; nothing locked or assigned |
| Data at 100×: resort with 400 arrivals and 400 departures on a Friday | Lists are one indexed query each, paginated; check-ins are short transactions (no gateway or key call inside), so 50 desks do not wait on each other |
| Twice / parallel: "check in" tapped twice, or two desks check in the same reservation | Guarded `UPDATE … WHERE "Status" = 'Confirmed'`: one wins; the other → `409 INVALID_TRANSITION { Current: "CheckedIn" }`; one key-encode job |

## Example — Standard, Bun + Hono + Drizzle

```ts
const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export async function AssignRoom(TenantId: string, ReservationId: string, RoomId: string) {
  try {
    return await db.transaction(async (Tx) => {
      const [Res] = await Tx.select({ RoomTypeId: Reservations.RoomTypeId, Arrival: Reservations.Arrival, Departure: Reservations.Departure }).from(Reservations)
        .where(and(eq(Reservations.TenantId, TenantId), eq(Reservations.Id, ReservationId), eq(Reservations.Status, "Confirmed"))).for("update")
      if (!Res) throw new AppError("RESERVATION_NOT_FOUND", 404)
      const [Room] = await Tx.select({ RoomTypeId: Rooms.RoomTypeId }).from(Rooms).where(and(eq(Rooms.TenantId, TenantId), eq(Rooms.Id, RoomId)))
      if (!Room) throw new AppError("ROOM_NOT_FOUND", 404)
      if (Room.RoomTypeId !== Res.RoomTypeId) throw new AppError("ROOM_TYPE_MISMATCH", 409)
      await Tx.update(RoomAssignments).set({ Status: "Released" })
        .where(and(eq(RoomAssignments.TenantId, TenantId), eq(RoomAssignments.ReservationId, ReservationId), eq(RoomAssignments.Status, "Assigned")))
      const [Row] = await Tx.insert(RoomAssignments).values({ TenantId, ReservationId, RoomId, FromDate: Res.Arrival, ToDate: Res.Departure, Status: "Assigned" }).returning()
      return Row
    })
  } catch (Err) {
    if (PgCode(Err) === "23P01") throw new AppError("ROOM_UNAVAILABLE", 409)
    throw Err
  }
}

export async function CheckOut(TenantId: string, ReservationId: string, UserId: string) {
  return db.transaction(async (Tx) => {
    const [Res] = await Tx.select({ Status: Reservations.Status }).from(Reservations)
      .where(and(eq(Reservations.TenantId, TenantId), eq(Reservations.Id, ReservationId))).for("update")
    if (!Res) throw new AppError("RESERVATION_NOT_FOUND", 404)
    if (Res.Status !== "CheckedIn") throw new AppError("INVALID_TRANSITION", 409, { Current: Res.Status, Requested: "CheckedOut" })
    const Windows = await Tx.select({ Id: Folios.Id, Window: Folios.Window, BalanceMinor: Folios.BalanceMinor }).from(Folios)
      .where(and(eq(Folios.TenantId, TenantId), eq(Folios.ReservationId, ReservationId), eq(Folios.Status, "Open"))).orderBy(Folios.Id).for("update")
    const Open = Windows.filter((W) => W.BalanceMinor !== 0n).map((W) => W.Window)
    if (Open.length) throw new AppError("FOLIO_BALANCE_NOT_ZERO", 409, { Windows: Open })
    await Tx.update(Reservations).set({ Status: "CheckedOut", CheckedOutAt: new Date(), Version: sql`${Reservations.Version} + 1` })
      .where(and(eq(Reservations.TenantId, TenantId), eq(Reservations.Id, ReservationId), eq(Reservations.Status, "CheckedIn")))
    if (Windows.length) await Tx.update(Folios).set({ Status: "Closed" }).where(and(eq(Folios.TenantId, TenantId), inArray(Folios.Id, Windows.map((W) => W.Id))))
    const [Stay] = await Tx.update(RoomAssignments).set({ Status: "Ended" })
      .where(and(eq(RoomAssignments.TenantId, TenantId), eq(RoomAssignments.ReservationId, ReservationId), eq(RoomAssignments.Status, "InHouse"))).returning({ RoomId: RoomAssignments.RoomId })
    if (Stay) await Tx.update(Rooms).set({ HkStatus: "Dirty", Occupancy: "Vacant", Version: sql`${Rooms.Version} + 1` }).where(and(eq(Rooms.TenantId, TenantId), eq(Rooms.Id, Stay.RoomId)))
    await Enqueue(Tx, TenantId, "RevokeKeys", { ReservationId })
    await WriteAudit(Tx, { TenantId, ActorId: UserId, Action: "Reservation.CheckedOut", EntityType: "Reservation", EntityId: ReservationId })
  })
}
```

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE "RoomAssignments" ADD CONSTRAINT "RoomAssignmentsNoOverlap"
  EXCLUDE USING gist ("TenantId" WITH =, "RoomId" WITH =, daterange("FromDate", "ToDate", '[)') WITH &&)
  WHERE ("Status" IN ('Assigned', 'InHouse', 'OutOfOrder'));
```

`AssignRoom` is for pre-assignment before arrival; an in-house room move updates `RoomId` on the `InHouse` row instead. The reservation row is locked first (missing or foreign → `404`, not in house → `409 INVALID_TRANSITION`), then its folios; the folio lock is taken before the status change, so a POS posting that commits first is seen in the balance and one that comes after finds the folio closed. A reservation with no open window still checks out (all windows settled earlier).

## Verify

- [ ] `[M]` 10 parallel assignments of one room to 10 reservations on overlapping dates: one succeeds, nine `409 ROOM_UNAVAILABLE`.
- [ ] `[M]` Back-to-back stays (departure 12th, arrival 12th) in the same room are both allowed.
- [ ] `[M]` Check-out with any window balance ≠ 0 changes nothing.
- [ ] `[S]` Check-out at 02:00 before night audit posts night D once; audit then posts nothing for it.
- [ ] `[S]` A failed check-in after a successful pre-authorisation produces exactly one void.
- [ ] `[A]` The overnight auto-assignment never assigns a room twice and lists every skipped reservation.

## Pitfalls

- **Checking "is room 305 free?" then inserting** → two guests given one room → exclusion constraint.
- **Calendar date for "arriving today"** → check-ins against the wrong business day after midnight → `Property.BusinessDate`.
- **Calling the key system or the gateway inside the transaction** → long locks and keys for check-ins that rolled back → before (hold) or after commit (keys).
- **Closing folios before reading balances under lock** → a late charge lands on a closed bill nobody pays → lock, check, close in one transaction.

## Related

`domains/hospitality/reservations-folio.md` · `domains/hospitality/housekeeping.md` · `domains/hospitality/guest-registration-id.md` · `domains/hospitality/night-audit.md` · `domains/booking/double-booking.md` · `backend/data/concurrency.md`
