# Event tickets and seat maps

- **Situation:** concerts, conferences, matches, cinema or theatre: ticket tiers with quotas, reserved seats on a map, holding seats while paying, "sold out", QR tickets, scanning at the gate, the same ticket shown twice, transferring a ticket, refunds when the event is cancelled.
- **Skip when:** appointment slots with one resource (`domains/booking/double-booking.md`); course or class seats (`domains/education/enrollment.md`); restaurant tables (`domains/restaurants/table-reservations.md`).
- **Decision:** general admission sells from a per-tier counter with one conditional increment; reserved seating has one row per seat per event that moves `Available → Held → Sold` by a single conditional `UPDATE` over all requested seats (all or nothing), with hold expiry checked inside that same statement; every sold seat or admission is a `Tickets` row with a random code, and check-in is a conditional update that admits each ticket once. Hold length, per-buyer limits, fees and codes are the owner's or the project's when stated; taxes and fees on tickets are dated configuration rows confirmed with the owner's accountant; atomic seat updates, the tenant filter and once-only admission stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | General admission tiers, a few hundred tickets, one scanner |
| Standard | Reserved seating, payment holds, per-buyer limits, transfers, several gates and offline scanners |
| Advanced | Stadium on-sales with a virtual queue, dynamic pricing, capped resale |

## Rules

### Minimum — always, never cut

- General admission: `TicketTiers (TenantId, EventId, Quota, Sold, Held)` with `CHECK ("Sold" + "Held" <= "Quota")`; take with `UPDATE … SET "Held" = "Held" + $n WHERE "Id" = $1 AND "TenantId" = $2 AND "Sold" + "Held" + $n <= "Quota" RETURNING`; no row is `409 TIER_SOLD_OUT` (default code).
- Reserved: `EventSeats (TenantId, EventId, SeatId, Status, HoldId, HoldBuyerId, HoldExpiresAt, TicketId)` primary key `(TenantId, EventId, SeatId)`. One `UPDATE` holds every requested seat where `Status = 'Available'` or `(Status = 'Held' AND HoldExpiresAt <= now)`; fewer rows back than requested rolls back and answers `409 SEATS_UNAVAILABLE` with the taken seat ids. Seat ids are passed with `inArray`, and the rows are locked in `SeatId` order first so two overlapping selections never deadlock.
- Seats per request: at least 1, at most the owner's limit (default 10), each id a bounded string; duplicates removed; anything else is `400 VALIDATION_FAILED` with `Details` on `SeatIds`.
- The price, fees and tier are copied onto each ticket at sale; the event's later price edits never change sold tickets.
- Ticket code: 128 random bits; the QR carries the code plus an HMAC so scanners reject forgeries offline; the code is stored hashed (unique `(TenantId, EventId, CodeHash)`) and never appears in URLs other than the ticket page's own token.
- Check-in: `UPDATE "Tickets" SET "CheckedInAt" = $now, "Gate" = $g WHERE "CodeHash" = $h AND "EventId" = $e AND "TenantId" = $t AND "Status" = 'Valid' AND "CheckedInAt" IS NULL RETURNING`; no row means used, cancelled or foreign, and the scanner shows which (`409 TICKET_ALREADY_USED` with time and gate, or `404 TICKET_NOT_FOUND`).

### Standard — adds

- General admission holds are `TierHolds (TenantId, TierId, Quantity, Status, ExpiresAt)` rows. Confirm and expiry each flip the hold with `WHERE "Status" = 'Open'` (to `Confirmed` or `Expired`) and, in the same transaction, move the tier's `Held` to `Sold` or release it by the same quantity, so a hold counts once; the expiry job runs every minute, because the tier counter cannot see lapsed holds by itself.
- Holds last 10 minutes by default. Payment confirmation converts seats to `Sold` only `WHERE "HoldId" = $h AND "Status" = 'Held'`; a payment for a hold that lost its seats goes to the refund path (`domains/payments-egypt/gateway-checkout.md` `PaidOnClosedOrder`).
- Per-buyer limit per event counts sold tickets plus open holds, checked with the buyer's row locked in the hold transaction.
- The seat map layout is static JSON per layout version, cached; seat status is served as a compact list per event cached for about 2 seconds; never one query per seat.
- A layout change after sales creates a new version for unsold seats only; removing a seat that has a ticket is `409 SEAT_HAS_TICKET`.
- Transfer reissues the ticket with a new code in one transaction; the old code becomes `Transferred` and fails at the gate.
- Offline scanners download a signed list of code hashes; uploads of offline scans are idempotent per `(TicketId)`; two gates admitting the same ticket offline are both recorded and the later one flagged.
- Event cancellation refunds every ticket through a queue with bounded concurrency (`domains/payments-egypt/gateway-refunds-voids.md`).
- Event times are stored UTC and shown in the venue's zone (default Africa/Cairo).

### Advanced — adds

- On-sale spikes go through a virtual queue that admits N buyers a second to the hold endpoint.
- Resale only through the platform with a price cap; a resale is a transfer plus a refund and a sale.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two buyers pick A1+A2 and A2+A3 (or A2+A1) at the same moment | Rows are locked in `SeatId` order, so no deadlock; one holds both of its seats; the other gets `409 SEATS_UNAVAILABLE` listing A2; no buyer ends with half a selection |
| Hold expired and the clean-up job has not run | The hold `UPDATE` treats it as available; the job only tidies |
| Payment succeeds after the hold expired and the seats were resold | The seats stay with the new buyer; the late payment is refunded |
| Screenshot of one QR shown at two gates | The first scan admits; the second gets `409 TICKET_ALREADY_USED` with the first time and gate |
| QR with an edited code | HMAC fails on the scanner; online lookup returns `404 TICKET_NOT_FOUND` |
| Request for 50 seats, or the same seat twice | 50 seats: `400 VALIDATION_FAILED` on `SeatIds`. Duplicates are removed before counting, so `[A1, A1]` holds one seat |
| Tenant B's staff scans a ticket of tenant A's event | `404 TICKET_NOT_FOUND`; `TenantId` and `EventId` are in the `WHERE` |
| Organiser removes a sold seat from the layout | `409 SEAT_HAS_TICKET` |
| Data at 100×: 50k-seat stadium on-sale, 5,000 requests a second | Holds are single `UPDATE`s on the `(TenantId, EventId, SeatId)` key; seat status from a 2-second cache; a virtual queue meters entry; no table locks |
| Twice / parallel: buyer double-clicks "pay" | Idempotency key on the order (`backend/reliability/idempotency.md`): one payment, one set of tickets |
| Twice / parallel: GA tier with 5 left and 20 buyers of 1 | The conditional increment admits exactly 5 |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function HoldSeats(TenantId: string, EventId: string, SeatIds: string[], BuyerId: string, Now: Date, MaxSeats = 10) {
  const Wanted = [...new Set(SeatIds)].sort()
  if (Wanted.length === 0 || Wanted.length > MaxSeats || Wanted.some((S) => S.length > 32)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "SeatIds", Code: "invalid_count" }])
  const HoldId = crypto.randomUUID()
  return db.transaction(async (Tx) => {
    await Tx.select({ SeatId: EventSeats.SeatId }).from(EventSeats)
      .where(and(eq(EventSeats.TenantId, TenantId), eq(EventSeats.EventId, EventId), inArray(EventSeats.SeatId, Wanted)))
      .orderBy(EventSeats.SeatId).for("update")
    const Held = await Tx.update(EventSeats)
      .set({ Status: "Held", HoldId, HoldBuyerId: BuyerId, HoldExpiresAt: new Date(Now.getTime() + 10 * 60_000) })
      .where(and(eq(EventSeats.TenantId, TenantId), eq(EventSeats.EventId, EventId), inArray(EventSeats.SeatId, Wanted),
        or(eq(EventSeats.Status, "Available"), and(eq(EventSeats.Status, "Held"), lte(EventSeats.HoldExpiresAt, Now)))))
      .returning({ SeatId: EventSeats.SeatId })
    if (Held.length !== Wanted.length) {
      const Got = new Set(Held.map((R) => R.SeatId))
      throw new AppError("SEATS_UNAVAILABLE", 409, { SeatIds: Wanted.filter((S) => !Got.has(S)) })
    }
    return { HoldId, SeatIds: Wanted }
  })
}

export async function CheckIn(TenantId: string, EventId: string, CodeHash: string, Gate: string, Now: Date) {
  const [Row] = await db.update(Tickets).set({ CheckedInAt: Now, Gate })
    .where(and(eq(Tickets.TenantId, TenantId), eq(Tickets.EventId, EventId), eq(Tickets.CodeHash, CodeHash), eq(Tickets.Status, "Valid"), isNull(Tickets.CheckedInAt)))
    .returning({ Id: Tickets.Id })
  if (Row) return Row
  const [Seen] = await db.select({ CheckedInAt: Tickets.CheckedInAt, Gate: Tickets.Gate }).from(Tickets)
    .where(and(eq(Tickets.TenantId, TenantId), eq(Tickets.EventId, EventId), eq(Tickets.CodeHash, CodeHash)))
  if (!Seen) throw new AppError("TICKET_NOT_FOUND", 404)
  throw new AppError("TICKET_ALREADY_USED", 409, { At: Seen.CheckedInAt, Gate: Seen.Gate })
}
```

Throwing inside the transaction rolls back the seats that were held, so a selection is all or nothing. Two overlapping holds serialise on the seat rows they share, always locked in `SeatId` order; the second re-evaluates the `WHERE` after the first commits and gets fewer rows. A cancelled or transferred ticket also lands in `TICKET_ALREADY_USED`'s branch; the scanner shows the stored status in that case.

## Verify

- [ ] `[M]` 100 parallel holds on overlapping seat pairs never leave a seat held twice or a buyer with a partial selection.
- [ ] `[M]` Scanning one ticket twice admits once; a forged code is rejected offline.
- [ ] `[S]` A payment for an expired, resold hold produces a refund, not a ticket.
- [ ] `[S]` A transferred ticket's old code fails at the gate.
- [ ] `[A]` The virtual queue keeps hold requests under the configured rate during a load test.

## Pitfalls

- **Holding seats one `UPDATE` per seat** → half a selection on conflict → one statement and a row-count check.
- **Relying on the expiry job to free seats** → sold out while seats sit expired → check expiry in the hold `WHERE`.
- **Sequential ticket numbers in the QR** → anyone prints valid tickets → random code plus HMAC.
- **Live seat status from the database per viewer** → the on-sale melts the database → short cache.

## Related

`domains/booking/double-booking.md` · `backend/data/concurrency.md` · `domains/inventory/reservations.md` · `domains/payments-egypt/gateway-checkout.md` · `domains/payments-egypt/gateway-refunds-voids.md` · `backend/reliability/idempotency.md`
