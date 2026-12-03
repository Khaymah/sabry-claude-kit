# Hotel room inventory and rates

- **Situation:** a hotel or resort PMS or booking engine: room types and how many are left per night, "الاوضة اتباعت مرتين", seasonal and weekend prices, rate plans (BAR, non-refundable, bed and breakfast, half board), single/double/triple prices, children's prices, stop sell, minimum stay, closed to arrival, prices "++" or inclusive.
- **Skip when:** a PMS or channel manager (Opera, Protel, SiteMinder) owns inventory and rates and we only display them; one holiday flat rented by the night with no room types (`domains/booking/rentals-equipment-vehicles.md`). A tour operator's contracted rooms at someone else's hotel: `domains/travel/allotments-pricing.md`.
- **Decision:** inventory is one row per `(RoomTypeId, StayDate)` holding `Capacity`, `OutOfOrder`, `OverbookLimit` and `Sold`, and a booking takes every night `[Arrival, Departure)` in one conditional `UPDATE` that must return one row per night, else the transaction rolls back with `409 ROOM_TYPE_SOLD_OUT`; prices and restrictions are rows per `(RatePlanId, RoomTypeId, StayDate)` read on the server and snapshotted per night on the reservation. Specific rooms are assigned later (`domains/hospitality/check-in-check-out.md`). Codes, column names, the MinLOS convention and horizons the owner or project already uses win; the atomic per-night take, the tenant filter and server-side prices are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One property, a few room types, one rate per night, direct bookings only |
| Standard | Several rate plans and meal plans, occupancy prices, restrictions, OTAs through a channel manager |
| Advanced | Many properties, revenue management (prices by occupancy), length-of-stay pricing, high booking traffic on peak dates |

## Rules

### Minimum — always, never cut

- Hotels sell room types by night. `StayDate` is a `date` in the property's zone (`Africa/Cairo` default, `backend/data/time-zones.md`); a stay 10 → 13 consumes nights 10, 11, 12. Never store nights as timestamps or count them by dividing milliseconds in local time.
- `RoomTypeInventory (TenantId, PropertyId, RoomTypeId, StayDate, Capacity, OutOfOrder, OverbookLimit, Sold, Oversold, Version)`, primary key `(TenantId, RoomTypeId, StayDate)`, `CHECK ("Sold" >= 0 AND "Sold" <= "Capacity" - "OutOfOrder" + "OverbookLimit")`.
- Take nights with one `UPDATE … SET "Sold" = "Sold" + $n WHERE <nights> AND "Sold" + $n <= <limit> RETURNING "StayDate"`; fewer rows than nights → throw, which rolls back the nights already taken. Never count free rooms and then insert (`backend/data/concurrency.md`).
- Release (cancel, shorter stay, no-show) is a relative decrement of exactly the released nights in the same transaction as the reservation's status or date change.
- A missing inventory row means not sellable. A daily job creates rows ahead (default 550 days); an arrival beyond the loaded horizon → `400 VALIDATION_FAILED` on `Arrival`.
- Validate at the edge: `Arrival >= Property.BusinessDate` (not the calendar date: before night audit at 01:30 the business date is still yesterday, `domains/hospitality/night-audit.md`), 1–30 nights (owner's maximum wins), `Adults` 1..room type maximum, 1–9 rooms per booking (more is a group, `domains/hospitality/group-bookings.md`).
- The client sends room type, rate plan, dates and occupancy only. Nightly amounts come from `Rates` and are copied into `ReservationNights (ReservationId, StayDate, AmountMinor, Currency)` (`backend/data/money.md`); a later rate change never reprices them.
- Every query filters `TenantId` and the user's allowed `PropertyId` (`backend/auth/scoped-access.md`); a foreign room type or rate plan → `404 ROOM_TYPE_NOT_FOUND` / `404 RATE_PLAN_NOT_FOUND`.

### Standard — adds

- `RatePlans (Code, MealPlan RO|BB|HB|FB|AI, PricesInclude Net|Inclusive, Currency, CancellationPolicyId, ParentRatePlanId, AdjustBps, AdjustMinor)`. "++" means taxes and service on top (`domains/hospitality/taxes-service-charge.md`).
- `Rates` hold one amount per `(RatePlanId, RoomTypeId, StayDate, Adults)`. Children are age bands per property (dated rows: free, % of adult, extra bed), confirmed with the hotel's contract, never constants.
- Derived plans (non-refundable = BAR − 10%, HB = BB + supplement per adult) are materialised into `Rates` in the same transaction that changes the parent, rounded half-up per night, so reads and channels get absolute numbers.
- Restrictions per `(RatePlanId, RoomTypeId, StayDate)`: `StopSell` on any night, `ClosedToArrival` on the arrival date, `ClosedToDeparture` on the departure date (a night not stayed), `MinLos`/`MaxLos` read from the arrival date. Arrival-based vs stay-through MinLOS is a property setting that must match what the channel manager applies. Violation → `409 RATE_RESTRICTED` with `Details: [{ Rule, StayDate }]`.
- Season loading by date range and weekdays (Thursday/Friday weekend prices) is one `INSERT … SELECT generate_series(...) ON CONFLICT DO UPDATE`, range at most 366 days; every changed row bumps the channel dirty version (`domains/hospitality/channel-manager-overbooking.md`).
- `OverbookLimit` is used only by staff holding the overbook permission (`backend/auth/rbac.md`) and is never included in what channels receive.
- Capacity changes and out-of-order rooms update `Capacity`/`OutOfOrder`; a `CHECK` failure (SQLSTATE `23514`, on `err.cause.code` with drizzle-orm 0.44+) means rooms are already sold → `409 CAPACITY_BELOW_SOLD` with the dates, nothing changed.
- Rate and restriction changes are audited with old and new values (`backend/data/audit-log.md`).

### Advanced — adds

- Prices driven by occupancy thresholds or a revenue system write ordinary `Rates` rows; the booking path never calls a pricing service inside its transaction.
- Length-of-stay rates ("7 nights for the price of 6") are a stay-level adjustment line with its rule id, not edited nightly amounts.
- Peak dates: keep the take as the last write before commit and payment outside the transaction, so the row lock lives milliseconds.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Stay 30 Mar → 2 Apr, and a stay across the night Egypt moves clocks | 3 nights from date arithmetic; nights are dates, so a 23- or 25-hour day changes nothing |
| 3-night stay, middle night sold out | The `UPDATE` returns 2 rows; throw rolls back nights 1 and 3; `409 ROOM_TYPE_SOLD_OUT { Dates: [middle night] }` |
| Walk-in at 01:30 before night audit | `Arrival` = business date (yesterday's calendar date) is accepted and that night is taken |
| MinLos 3 on 31 Dec, guest arrives 30 Dec for 2 nights | Arrival-based: allowed (30 Dec has MinLos 1); stay-through setting: `409 RATE_RESTRICTED`; the property setting decides, tested both ways |
| Departure on a `ClosedToDeparture` date; staying through it | Departure on it → `409 RATE_RESTRICTED { Rule: "ClosedToDeparture" }`; staying through is allowed |
| BAR raised after a booking, guest then extends 2 nights | Existing nights keep their snapshot; the 2 new nights are priced from today's rows (owner may choose "keep original rate"; one rule, tested) |
| Manager sets 5 rooms out of order where only 3 are unsold | `CHECK` fails → `409 CAPACITY_BELOW_SOLD { Dates }`; the manager moves bookings or overbooks deliberately |
| Request with another tenant's `RoomTypeId`, `Adults: 9`, 400 nights or a price in the body | `404 ROOM_TYPE_NOT_FOUND`; `400 VALIDATION_FAILED` for occupancy and length; the price field is ignored |
| Data at 100×: 300 properties × 15 room types × 550 days (2.5M rows) | Availability for 7 nights × 15 types is one range query on the primary key with `inArray` on room types, grouped by type; a 366-day season load is one `INSERT … SELECT` |
| Twice / parallel: two guests book the last room for the same nights | Row locks serialise the two `UPDATE`s; the second sees `Sold` at the limit, gets fewer rows and `409 ROOM_TYPE_SOLD_OUT`; `Sold` ends at the limit, never above |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function NightsBetween(Arrival: string, Departure: string): string[] {
  const Out: string[] = []
  for (let T = Date.parse(`${Arrival}T00:00:00Z`); T < Date.parse(`${Departure}T00:00:00Z`); T += 86_400_000) Out.push(new Date(T).toISOString().slice(0, 10))
  return Out
}

export async function TakeRoomNights(Tx: TTx, I: { TenantId: string; RoomTypeId: string; Arrival: string; Departure: string; Rooms: number; AllowOverbook: boolean }) {
  const Inv = RoomTypeInventory
  const Limit = I.AllowOverbook ? sql`${Inv.Capacity} - ${Inv.OutOfOrder} + ${Inv.OverbookLimit}` : sql`${Inv.Capacity} - ${Inv.OutOfOrder}`
  const Taken = await Tx.update(Inv)
    .set({ Sold: sql`${Inv.Sold} + ${I.Rooms}`, Version: sql`${Inv.Version} + 1` })
    .where(and(eq(Inv.TenantId, I.TenantId), eq(Inv.RoomTypeId, I.RoomTypeId), gte(Inv.StayDate, I.Arrival), lt(Inv.StayDate, I.Departure), sql`${Inv.Sold} + ${I.Rooms} <= ${Limit}`))
    .returning({ StayDate: Inv.StayDate })
  const Nights = NightsBetween(I.Arrival, I.Departure)
  if (Taken.length !== Nights.length) {
    const Got = new Set(Taken.map((R) => R.StayDate))
    throw new AppError("ROOM_TYPE_SOLD_OUT", 409, { Dates: Nights.filter((D) => !Got.has(D)) })
  }
}

type TRestriction = { StayDate: string; StopSell: boolean; ClosedToArrival: boolean; ClosedToDeparture: boolean; MinLos: number; MaxLos: number | null }

export function CheckRestrictions(Rows: TRestriction[], Arrival: string, Departure: string) {
  const Nights = NightsBetween(Arrival, Departure).length
  const ByDate = new Map(Rows.map((R) => [R.StayDate, R]))
  const Fails: { Rule: string; StayDate: string }[] = []
  for (const D of NightsBetween(Arrival, Departure)) if (ByDate.get(D)?.StopSell) Fails.push({ Rule: "StopSell", StayDate: D })
  const First = ByDate.get(Arrival)
  if (First?.ClosedToArrival) Fails.push({ Rule: "ClosedToArrival", StayDate: Arrival })
  if (First && Nights < First.MinLos) Fails.push({ Rule: "MinLos", StayDate: Arrival })
  if (First?.MaxLos != null && Nights > First.MaxLos) Fails.push({ Rule: "MaxLos", StayDate: Arrival })
  if (ByDate.get(Departure)?.ClosedToDeparture) Fails.push({ Rule: "ClosedToDeparture", StayDate: Departure })
  if (Fails.length) throw new AppError("RATE_RESTRICTED", 409, Fails)
}
```

`NightsBetween` steps date-only strings in UTC, where no day has 23 hours. The restriction rows are read with `StayDate` in `[Arrival, Departure]` (inclusive, for the departure check) in one query. A booking of several room types takes them sorted by `RoomTypeId`. PostgreSQL does not promise the row-lock order of a multi-row `UPDATE`, so two overlapping stays can rarely deadlock: retry the whole transaction once on `40P01`, read from `err.cause.code` first (drizzle-orm 0.44+ wraps driver errors), then `err.code`.

Other stacks: the same conditional `UPDATE` with an affected-row count works in Prisma (`updateMany` + `count`) or Laravel (`whereBetween(...)->whereRaw(...)->increment(...)`).

## Verify

- [ ] `[M]` 20 parallel bookings for the last room on the same 3 nights: exactly one succeeds, `Sold` never exceeds the limit (`quality/testability/concurrency-tests.md`).
- [ ] `[M]` A stay with one sold-out night leaves `Sold` unchanged on its other nights.
- [ ] `[M]` Changing a rate leaves existing `ReservationNights` amounts unchanged.
- [ ] `[S]` CTA, CTD, MinLos and StopSell each produce `409 RATE_RESTRICTED` with the right `Rule` and date.
- [ ] `[S]` Changing a parent BAR updates derived plans in the same transaction and marks them dirty for channels.
- [ ] `[A]` A peak-day load test (50 bookings/s on one room type) keeps p95 under budget with no deadlocks.

## Pitfalls

- **Counting free rooms then inserting the reservation** → oversold rooms on busy nights → one conditional `UPDATE` per stay.
- **Nights from `(Departure - Arrival) / 86400000` on local timestamps** → a night lost or added around DST → date arithmetic.
- **Pricing the stay from today's rates at check-out** → the guest is billed a different price than confirmed → per-night snapshot.
- **Overbook allowance pushed to OTAs** → the hotel walks guests every weekend → channels get physical availability only.

## Related

`domains/hospitality/reservations-folio.md` · `domains/hospitality/channel-manager-overbooking.md` · `domains/hospitality/taxes-service-charge.md` · `domains/booking/availability.md` · `backend/data/concurrency.md` · `backend/data/effective-dating.md` · `backend/data/money.md`
