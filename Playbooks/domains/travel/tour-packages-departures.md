# Tour packages and departures

- **Situation:** a travel agency or tour operator sells packages (رحلات / برامج سياحية): Sharm or Hurghada weekends, a Luxor–Aswan Nile cruise, Turkey or Dubai trips, fixed departure dates with a bus or flight and hotel nights, prices per person in single/double/triple rooms, children with or without bed, deposit then balance before travel, minimum group size, "the trip is full", twin-share for solo travellers.
- **Skip when:** each trip is tailor-made from supplier services with no shared departure (`domains/travel/supplier-bookings.md`); Hajj and Umrah programmes add their own rules (`domains/travel/hajj-umrah-groups.md`).
- **Decision:** a package is a template and each departure is a dated row with seat and room capacity, counters and a minimum; a booking takes seats and rooms with one conditional `UPDATE` (`SeatsSold + Seats <= SeatsCapacity AND RoomsSold + Rooms <= RoomsCapacity`), prices each traveller on the server from the departure's price rows by room occupancy and age on the departure date, snapshots the lines and a payment schedule, and a departure below its minimum on its guarantee date is cancelled or run only by an explicit decision. Price bands, deposit rules, codes and statuses the owner or project already uses win; the conditional take, server-side prices and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few departures a month, one price per person, paid in full at booking |
| Standard | Occupancy and child prices, deposits and balance due dates, minimum pax, twin-share, waitlists |
| Advanced | Hundreds of departures, several departure cities, price by load factor, agents selling the same departures |

## Rules

### Minimum — always, never cut

- `Departures (TenantId, PackageId, DepartureDate, ReturnDate, SeatsCapacity, SeatsSold, RoomsCapacity, RoomsSold, MinPax, GuaranteeBy, Status, Version)` with `CHECK ("SeatsSold" BETWEEN 0 AND "SeatsCapacity" AND "RoomsSold" BETWEEN 0 AND "RoomsCapacity")`. Statuses `Open → Guaranteed → Closed → Departed`, or `Cancelled`.
- Taking space is one conditional `UPDATE … RETURNING` on both counters; no row → `409 DEPARTURE_FULL { SeatsLeft, RoomsLeft }`. Cancelling releases both by relative decrement in the same transaction as the status change.
- Seats count adults and children; infants take no seat unless the package says so (bus with a seat per person, flight with a lap infant: a package setting).
- The client sends departure, rooms and travellers (name, birth date, room index); prices come from `DeparturePrices (DepartureId, Occupancy, PaxType, AmountMinor, Currency)`; any price in the body is ignored. Each traveller's line is snapshotted on the booking (`backend/data/money.md`).
- Child or infant category is computed from the birth date on the departure date in the agency zone (`Africa/Cairo` default), from the package's dated age bands; never from a dropdown the customer picks.
- Validate at the edge: 1–20 travellers per booking (more is a group), 1–10 rooms, room occupancy within the package's allowed set, Latin names as in the passport for trips abroad (2–60 characters), departure `Open` or `Guaranteed` and in the future.
- Every query filters `TenantId`; another tenant's departure → `404 DEPARTURE_NOT_FOUND`. Create requests carry an `Idempotency-Key` (`backend/reliability/idempotency.md`).

### Standard — adds

- Payment schedule rows per booking from the package's dated policy (e.g. 30% at booking, balance 21 days before departure); a job flags unpaid balances on the due date and, after the owner's grace, cancels with the fee from `domains/travel/supplier-cancellation-penalties.md`, releasing space.
- Guarantee: reaching `MinPax` flips `Open → Guaranteed` by a conditional update; on `GuaranteeBy` a departure still below the minimum goes to a manager decision (run at a loss, merge with another date, or cancel with full refunds and supplier cancellations inside their free windows). Never auto-run or auto-cancel silently.
- Twin-share: a solo traveller asking to share holds a shared-room request; unmatched by the share deadline, the single supplement is added as a priced line and the customer told, or the request is matched by staff.
- Component capacity: the departure's seats and rooms are the minimum across its bus, flight block and hotel allotment (`domains/travel/allotments-pricing.md`); lowering a component below what is sold → `409 CAPACITY_BELOW_SOLD`.
- Foreign-currency costs do not reprice a sold departure: the selling price in EGP is set per departure by the owner; a payment in USD records its rate (`domains/accounting/multi-currency.md`).
- Full departures accept a waitlist (`domains/booking/waitlists.md`); a cancellation offers the space in order.
- Itinerary changes after sale are versioned and sent to booked customers; whether a change lets them cancel free is the owner's and lawyer's rule, stored per change.

### Advanced — adds

- Several departure cities feed one departure through per-city seat sub-counters with the same conditional take.
- Price by load factor: a job writes new `DeparturePrices` rows effective from a time; bookings snapshot the price valid at booking.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Family of 4 asks for 2 seats left | `409 DEPARTURE_FULL { SeatsLeft: 2, RoomsLeft: 1 }`; waitlist offered; nothing taken |
| Bus has 10 seats left but the hotel allotment has 1 double room | A family needing 2 rooms gets `409 DEPARTURE_FULL { RoomsLeft: 1 }` |
| Child born 2014-08-10, departure 2026-08-12 | 12 on the departure date → priced by the band that covers 12, whatever the age at booking |
| Request includes `PriceMinor: 100` per traveller, `PaxType: "Infant"` for a 9-year-old, or 300-character names | Price ignored; category recomputed from birth date; names `400 VALIDATION_FAILED` |
| Departure at 18 of `MinPax` 20 on `GuaranteeBy` | Listed for the manager; cancelling creates full refund rows and supplier cancellations, and notifies every traveller |
| Solo traveller unmatched for twin-share at the deadline | Single supplement line added, customer notified; or staff pairs them |
| Balance unpaid at the due date | Flagged; after grace, cancelled with the policy fee, space released, customer notified |
| Agent of another tenant books `DepartureId` of ours | `404 DEPARTURE_NOT_FOUND` |
| Data at 100×: 2,000 departures a year, 300 bookings a minute on summer launch day | Search by `(TenantId, DepartureDate, Status)` with a 366-day window cap; each booking is one conditional update on its departure row; payment calls after commit |
| Twice / parallel: two agents book the last seat; a customer double-taps "book" | The conditional update lets one in, the other gets `409 DEPARTURE_FULL`; the double tap returns the first booking through the idempotency key |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Departures = pgTable("Departures", {
  Id: uuid("Id").primaryKey().defaultRandom(), TenantId: uuid("TenantId").notNull(), PackageId: uuid("PackageId").notNull(),
  DepartureDate: date("DepartureDate", { mode: "string" }).notNull(), Status: text("Status").notNull(), MinPax: integer("MinPax").notNull(),
  SeatsCapacity: integer("SeatsCapacity").notNull(), SeatsSold: integer("SeatsSold").notNull().default(0),
  RoomsCapacity: integer("RoomsCapacity").notNull(), RoomsSold: integer("RoomsSold").notNull().default(0),
}, (T) => [check("DeparturesSold", sql`${T.SeatsSold} BETWEEN 0 AND ${T.SeatsCapacity} AND ${T.RoomsSold} BETWEEN 0 AND ${T.RoomsCapacity}`)])

export async function TakeDepartureSpace(Tx: TTx, TenantId: string, DepartureId: string, Seats: number, Rooms: number) {
  const D = Departures
  const [Row] = await Tx.update(D).set({ SeatsSold: sql`${D.SeatsSold} + ${Seats}`, RoomsSold: sql`${D.RoomsSold} + ${Rooms}` })
    .where(and(eq(D.TenantId, TenantId), eq(D.Id, DepartureId), inArray(D.Status, ["Open", "Guaranteed"]),
      sql`${D.SeatsSold} + ${Seats} <= ${D.SeatsCapacity}`, sql`${D.RoomsSold} + ${Rooms} <= ${D.RoomsCapacity}`))
    .returning({ SeatsSold: D.SeatsSold, MinPax: D.MinPax })
  if (!Row) {
    const [Now] = await Tx.select({ Status: D.Status, SeatsLeft: sql<number>`${D.SeatsCapacity} - ${D.SeatsSold}`, RoomsLeft: sql<number>`${D.RoomsCapacity} - ${D.RoomsSold}` })
      .from(D).where(and(eq(D.TenantId, TenantId), eq(D.Id, DepartureId)))
    if (!Now) throw new AppError("DEPARTURE_NOT_FOUND", 404)
    throw new AppError("DEPARTURE_FULL", 409, Now)
  }
  if (Row.SeatsSold >= Row.MinPax) await Tx.update(D).set({ Status: "Guaranteed" }).where(and(eq(D.TenantId, TenantId), eq(D.Id, DepartureId), eq(D.Status, "Open")))
}

export function AgeOn(BirthDate: string, OnDate: string) {
  const [By, Bm, Bd] = BirthDate.split("-").map(Number)
  const [Y, M, Dd] = OnDate.split("-").map(Number)
  return Y - By - (M < Bm || (M === Bm && Dd < Bd) ? 1 : 0)
}
```

`AgeOn` compares calendar parts, so no time-zone arithmetic is involved; a 29 February birthday turns a year older on 1 March in non-leap years. The second read after a failed update only explains the failure; the decision was made by the conditional `UPDATE`.

## Verify

- [ ] `[M]` 30 parallel bookings of one seat on a departure with 10 seats: 10 succeed, `SeatsSold = 10`.
- [ ] `[M]` A tampered price or pax type in the request does not change the booked lines.
- [ ] `[S]` `AgeOn("2014-08-10", "2026-08-09")` is 11 and `AgeOn("2014-08-10", "2026-08-10")` is 12.
- [ ] `[S]` Reaching `MinPax` flips the departure to `Guaranteed` once; cancelling below it does not flip back silently (owner rule, tested).
- [ ] `[S]` An unpaid balance past grace cancels the booking and releases its seats and rooms exactly once.
- [ ] `[A]` Per-city sub-counters never exceed the departure's total under parallel bookings.

## Pitfalls

- **Counting bookings to decide "full"** → oversold buses and hotel rooms → conditional counters.
- **Only a seat counter** → a full hotel allotment while seats remain → seats and rooms both.
- **Child price picked by the customer** → adults booked as children → age from birth date on the departure date.
- **Auto-cancelling under-minimum departures by cron** → customers told nothing, suppliers still charging → manager decision with refunds and supplier cancellations.

## Related

`domains/travel/supplier-bookings.md` · `domains/travel/allotments-pricing.md` · `domains/travel/supplier-cancellation-penalties.md` · `domains/booking/waitlists.md` · `backend/data/concurrency.md` · `backend/data/money.md` · `backend/reliability/idempotency.md`
