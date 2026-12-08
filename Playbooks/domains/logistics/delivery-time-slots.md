# Delivery time slots

- **Situation:** the customer picks a delivery window at checkout ("tomorrow 10–2"), slot capacity per area, same-day cut-off ("order before 12 for today"), slots filling up, groceries and bulky goods, Ramadan and Friday windows, "we promised a slot and missed it", moving an order to another slot, "المعاد اتملى".
- **Skip when:** appointments with a person or a room (clinic, salon): `domains/booking/availability.md` and `domains/booking/double-booking.md`; deliveries go out "within 2–3 days" with no window the customer chooses.
- **Decision:** slots are capacity rows per zone, Cairo date and window, generated ahead from templates with a stored `CutoffAt`; checkout holds capacity by a conditional increment (`"Used" + $Points <= "Capacity" AND "CutoffAt" > now`) with an expiring hold row, payment converts the hold, and the chosen window is stored on the delivery as `WindowStart`, `WindowEnd` and `PromisedBy`. Hold length, cut-offs and codes are defaults when the project has none; database-enforced capacity, server time for cut-offs and the tenant filter stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few fixed windows per day, a capacity per window, server-side cut-off |
| Standard | Per-zone capacity, holds during checkout, capacity points for bulky orders, moving between slots |
| Advanced | Capacity from planned routes and drivers, dynamic slot fees, narrowed ETA windows on the day |

## Rules

### Minimum — always, never cut

- `DeliverySlots(Id, TenantId, ZoneId, Day date, StartsAt, EndsAt timestamptz, CutoffAt timestamptz, Capacity, Used)` with `CHECK ("Used" >= 0 AND "Used" <= "Capacity")` and unique `(TenantId, ZoneId, StartsAt)`.
- Showing remaining capacity is advisory; the write decides: conditional `UPDATE … SET "Used" = "Used" + $Points WHERE "Used" + $Points <= "Capacity" AND "CutoffAt" > $Now RETURNING`. No row: unknown or other tenant → `404 SLOT_NOT_FOUND`; past cut-off → `409 SLOT_CLOSED`; else `409 SLOT_FULL`, with the next three open slots.
- Cut-offs use the server clock against the stored `CutoffAt`, never the client's time or a "today" computed in UTC.
- The slot must belong to the delivery address's zone (`domains/logistics/zones-pricing.md`); a slot id of another zone → `409 SLOT_ZONE_MISMATCH`.
- The order or delivery stores `SlotId`, `WindowStart`, `WindowEnd`, and `PromisedBy = WindowEnd` for the SLA flags of `domains/logistics/tracking-status.md`.

### Standard — adds

- Holds: `SlotHolds(Id, SlotId, CartId, Points, ExpiresAt, Status)` with `Held → Confirmed | Released` and one live hold per cart (partial unique `(TenantId, CartId) WHERE "Status" = 'Held'`); default hold 15 minutes, longer only for card 3-D Secure or Fawry (`domains/payments-egypt/fawry-reference-pay.md` reference expiry ≥ hold, or re-claim at payment).
- Confirming converts the hold by a guarded update `WHERE "Status" = 'Held'`; a hold the expiry job already released re-claims capacity with the same conditional increment, else `409 SLOT_FULL` and the customer picks again (payment kept, order pending a slot).
- The expiry job releases holds in batches (`UPDATE … WHERE "Status" = 'Held' AND "ExpiresAt" < now() … RETURNING "SlotId", "Points"`) and decrements the slots in the same transaction, grouped per slot.
- Capacity points: an order costs `Points` from its size (default 1; bulky or over N kg costs more), computed on the server.
- Moving a hold or a booked delivery to another slot: lock both slot rows in `Id` order, increment the new one conditionally, then decrement the old one, in one transaction; full → `409 SLOT_FULL` and the old slot is kept.
- Slots are generated 14 days ahead by a job from per-zone weekday templates in local Cairo times, skipping holidays of `backend/data/working-days-holidays-calendar.md`; Ramadan uses a dated template set (iftar shifts the evening window daily); templates are rows, never constants.
- Lowering capacity: `UPDATE … SET "Capacity" = $New WHERE "Used" <= $New`; no row → `409 CAPACITY_BELOW_BOOKED`. Closing a slot (weather, unrest) sets capacity to `Used` and asks booked customers to move.
- When the day's ETA passes `WindowEnd`, the customer is told before the window ends, not after.

### Advanced — adds

- Capacity is derived from the drivers rostered for the zone and window (stops per driver-hour) and recomputed when the roster changes, never below `Used`.
- Slot fees (express, evening) are surcharges on the quote (`domains/logistics/zones-pricing.md`), stored on the hold so the price cannot change between selection and payment.
- After route publish (`domains/logistics/route-optimisation.md`) the customer gets a narrowed window inside the slot.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two customers take the last unit of a slot at the same second | One conditional update succeeds; the other gets `409 SLOT_FULL` with the next open slots |
| Order placed 11:59:58 Cairo for a same-day slot whose cut-off is 12:00 | Accepted if the hold commits before `CutoffAt` by the server clock; the client's clock is ignored |
| Payment completes 20 minutes after a 15-minute hold, slot now full | Hold already released; re-claim fails; `409 SLOT_FULL`; the order is paid and waits for a new slot choice, never cancelled silently |
| Admin cuts capacity from 50 to 30 with 40 used | `409 CAPACITY_BELOW_BOOKED`; capacity stays 50 |
| Slots generated for the day Egypt changes to or from summer time | Generated from local wall-clock times with the zone rules of that date (`backend/data/time-zones.md`); no window shifts by an hour |
| Customer edits the slot id in the request to another zone's slot or another tenant's | Other zone → `409 SLOT_ZONE_MISMATCH`; other tenant → `404 SLOT_NOT_FOUND` from the tenant-filtered update |
| A cart holds slot A and moves to B while another cart moves B to A | Both lock A and B in `Id` order, so they serialise; no deadlock; both moves succeed if capacity allows |
| `Points` of 0 or 500 sent by the client | Ignored; points are computed by the server from the cart |
| Data at 100×: 200 zones × 6 windows × 14 days (16,800 slots), 2,000 slot-list reads/s at a Ramadan peak | Lists come from index `(TenantId, ZoneId, Day)` and a 10 s cache per zone and day; holds always hit the row, one primary-key update each |
| Twice / parallel: checkout submits "hold" twice for the same cart | Partial unique index on the live hold; the second returns the existing hold for the same slot, or moves it if the slot differs |
| Twice / parallel: the expiry job and the confirm touch the same hold | Both are guarded on `"Status" = 'Held'`; whichever commits first wins; the other re-claims or does nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function HoldSlot(TenantId: string, CartId: string, SlotId: string, Points: number, Now: Date) {
  return db.transaction(async (Tx) => {
    const [Old] = await Tx.select().from(SlotHolds)
      .where(and(eq(SlotHolds.TenantId, TenantId), eq(SlotHolds.CartId, CartId), eq(SlotHolds.Status, "Held"))).for("update")
    if (Old?.SlotId === SlotId) return Old
    await Tx.select({ Id: DeliverySlots.Id }).from(DeliverySlots)
      .where(and(eq(DeliverySlots.TenantId, TenantId), inArray(DeliverySlots.Id, Old ? [SlotId, Old.SlotId] : [SlotId])))
      .orderBy(DeliverySlots.Id).for("update")
    const [Slot] = await Tx.update(DeliverySlots).set({ Used: sql`${DeliverySlots.Used} + ${Points}` })
      .where(and(eq(DeliverySlots.Id, SlotId), eq(DeliverySlots.TenantId, TenantId),
        sql`${DeliverySlots.Used} + ${Points} <= ${DeliverySlots.Capacity}`, gt(DeliverySlots.CutoffAt, Now)))
      .returning({ Id: DeliverySlots.Id })
    if (!Slot) {
      const [S] = await Tx.select({ CutoffAt: DeliverySlots.CutoffAt }).from(DeliverySlots)
        .where(and(eq(DeliverySlots.Id, SlotId), eq(DeliverySlots.TenantId, TenantId)))
      if (!S) throw new AppError("SLOT_NOT_FOUND", 404)
      throw new AppError(S.CutoffAt <= Now ? "SLOT_CLOSED" : "SLOT_FULL", 409)
    }
    if (Old) {
      await Tx.update(SlotHolds).set({ Status: "Released" }).where(and(eq(SlotHolds.Id, Old.Id), eq(SlotHolds.TenantId, TenantId)))
      await Tx.update(DeliverySlots).set({ Used: sql`${DeliverySlots.Used} - ${Old.Points}` })
        .where(and(eq(DeliverySlots.Id, Old.SlotId), eq(DeliverySlots.TenantId, TenantId)))
    }
    const [Hold] = await Tx.insert(SlotHolds)
      .values({ TenantId, CartId, SlotId, Points, Status: "Held", ExpiresAt: new Date(Now.getTime() + 15 * 60_000) }).returning()
    return Hold
  })
}
```

`Points` comes from the server's cart sizing, and the zone check runs before this call. The cart's live hold is locked first, then the slot rows in `Id` order, so two carts swapping slots serialise instead of deadlocking. Two first-time holds for one cart in parallel both see no `Old`; the second insert hits the live-hold unique index, its transaction (and its increment) rolls back, and the route handler maps that `23505` (read with `PgCode` (`backend/data/advisory-locks.md`), the wrapper's own `code` is not it) to a read of the existing hold. The `CHECK` on `Used` is the last wall if a code path forgets the condition. Typechecked with drizzle-orm 0.45 and TypeScript 5.9 against stub tables.

Other stacks: the same conditional increment and lock order in any ORM; Prisma `updateMany` and check `count`.

## Verify

- [ ] `[M]` 20 parallel holds on a slot with 5 free units give exactly 5 holds and 15 `409 SLOT_FULL`.
- [ ] `[M]` A hold attempted one second after `CutoffAt` returns `409 SLOT_CLOSED` whatever the client clock says.
- [ ] `[S]` Expired holds are released and `Used` returns to the confirmed count; confirm after release re-claims or returns 409.
- [ ] `[S]` Lowering capacity below `Used` returns `409 CAPACITY_BELOW_BOOKED`.
- [ ] `[A]` A roster change recomputes capacity without going below `Used`.

## Pitfalls

- **Counting orders per slot with `SELECT COUNT(*)` then inserting** → overbooked windows at peak → conditional increment.
- **Cut-off checked in the browser or in UTC** → orders after 12:00 Cairo get same-day slots → stored `CutoffAt`, server clock.
- **Holds without expiry** → abandoned carts block real customers → `ExpiresAt` plus a release job.
- **Windows stored as text like "10-2"** → SLA flags and DST days break → `timestamptz` start and end.

## Related

`domains/booking/double-booking.md` · `domains/logistics/zones-pricing.md` · `domains/logistics/tracking-status.md` · `domains/logistics/route-optimisation.md` · `domains/logistics/delivery-attempts-rescheduling.md` · `backend/data/time-zones.md` · `backend/data/working-days-holidays-calendar.md` · `backend/data/concurrency.md`
