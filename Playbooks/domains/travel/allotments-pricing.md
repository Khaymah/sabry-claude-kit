# Hotel allotments and contract pricing (tour operator)

- **Situation:** a tour operator or agency contracts rooms at hotels it does not own (الوتمنت / كونتراكت): 10 rooms a night at a Sharm or Hurghada hotel with a 14-day release, net rates per season, meal plan and occupancy, child policy, mandatory gala dinners on 24 and 31 December, early-booking offers, stop sale from the hotel, markup to the selling price, selling from the allotment vs "on request".
- **Skip when:** we are the hotel (`domains/hospitality/room-inventory-rates.md`, `domains/hospitality/group-bookings.md`); every room is booked live from a bed bank with no contract (`domains/travel/supplier-bookings.md`).
- **Decision:** an allotment is one row per `(ContractId, RoomTypeCode, StayDate)` with `Allotted`, `Sold`, `ReleaseDays` and `StopSale`; a sale takes all nights in one conditional `UPDATE` that also requires the arrival to be outside the release period in the hotel's zone, otherwise the rooms are requested from the hotel "on request" and never taken from the allotment; prices come from dated contract rows (season × room type × meal plan × occupancy, supplements, child bands, offers) in the contract currency, marked up per night in integer minor units with one rounding rule, and snapshotted on the booking. Contract structures, markup rules and codes the owner uses win; the conditional take, the release rule and snapshotted prices are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few hotels, one season price per room type, allotments checked by staff |
| Standard | Many contracts, seasons, meal plans, child policies, supplements, release and stop sale, agents selling |
| Advanced | Hundreds of contracts, early-booking and long-stay offers, cheapest-contract selection, sub-allotments per agent |

## Rules

### Minimum — always, never cut

- `HotelContracts (TenantId, SupplierId, Currency, ValidFrom, ValidTo, Status)`, `ContractRates (ContractId, RoomTypeCode, MealPlan, Occupancy, FromDate, ToDate, NetMinor)` with an exclusion constraint against overlapping periods per `(ContractId, RoomTypeCode, MealPlan, Occupancy)` (`btree_gist`, `backend/data/effective-dating.md`).
- `Allotments (TenantId, ContractId, RoomTypeCode, StayDate, Allotted, Sold, ReleaseDays, StopSale)` with `CHECK ("Sold" >= 0)`.
- Take = `UPDATE … SET "Sold" = "Sold" + $rooms WHERE <contract, type, nights> AND "Sold" + $rooms <= "Allotted" AND NOT "StopSale" RETURNING`, run only when `Arrival >= HotelToday + ReleaseDays` of the arrival night; fewer rows than nights → rollback and `409 ALLOTMENT_EXHAUSTED { Dates }`; inside the release period → `409 ALLOTMENT_RELEASED`. The caller may then create an on-request supplier booking instead (`domains/travel/supplier-bookings.md`).
- `HotelToday` is the local date in the hotel's zone (`Africa/Cairo` for Egyptian hotels, DST-aware, `backend/data/time-zones.md`), never the server's date.
- Selling price per night = net (season row of that night) + mandatory supplements of that date + child prices by band, then markup (basis points or fixed per night) half-up per night, summed (`backend/data/money.md`). Each night's net, markup and rate-row ids are snapshotted on the booking.
- Child bands come from the contract (e.g. first child 2–11.99 free with two adults, second child 50%), evaluated on the check-in date from the birth date; never a customer-picked category.
- Every query filters `TenantId`; agents see selling prices only (`domains/travel/agent-b2b-commission.md`); another tenant's contract → `404 CONTRACT_NOT_FOUND`.

### Standard — adds

- Net in the contract currency (USD, EUR or EGP); selling in EGP converts with the rate from the owner's dated FX table for that contract or season, stored on the booking (`domains/accounting/multi-currency.md`); never a live rate per request.
- Stop sale from the hotel sets `StopSale` for dates and room types; existing bookings are honoured; it is audited with the hotel's message reference.
- Hotel reduces the allotment: `UPDATE … SET "Allotted" = $new WHERE "Sold" <= $new` → else `409 ALLOTMENT_BELOW_SOLD` (renegotiate or move bookings).
- Minimum stay and closed-to-arrival on contract dates (e.g. 3 nights over Christmas) checked like hotel restrictions (`domains/hospitality/room-inventory-rates.md`) → `409 RATE_RESTRICTED`.
- Early-booking offers are dated rows (book by, stay from–to, percent, combinable flag) applied to the net or the selling price as the contract says; the booking stores which offer applied.
- A report lists unsold rooms whose release date is within 3 days, so sales can push them or return them formally.
- Contract import from Excel is idempotent per contract and version (`backend/files/idempotent-imports.md`); overlaps are rejected by the constraint with the conflicting rows listed.

### Advanced — adds

- Several contracts for one hotel: the search picks the cheapest valid net with allotment left; the take uses that contract, and a failure retries the next one inside the same request.
- Sub-allotments for big agents draw from the parent row with the same conditional counter.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Release 14 days; arrival 13 days from today in Cairo | `409 ALLOTMENT_RELEASED`; staff create an on-request booking with the hotel |
| 7-night stay, night 4 has `Sold = Allotted` | 6 rows returned → rollback → `409 ALLOTMENT_EXHAUSTED { Dates: [night 4] }`; nothing taken |
| Stay 29 Dec – 2 Jan with a mandatory gala dinner on 31 Dec | Gala supplement per adult (and child band) added on that night; it cannot be removed by the agent |
| Stay crosses from low to high season | Each night priced from its own season row |
| Child 12 years old on the check-in date, band 2–11.99 | Priced as an adult in the room's occupancy |
| Hotel raises its net after we sold | Sold bookings keep their snapshot; new sales use the new row |
| Hotel cuts the allotment from 10 to 5 with 7 sold | `409 ALLOTMENT_BELOW_SOLD`; nothing changed until bookings are moved or the hotel agrees |
| Import with two season rows overlapping for one room type | Exclusion constraint (`23P01`, read with `PgCode` (`backend/data/advisory-locks.md`)) → `409 CONTRACT_RATE_OVERLAP` with both rows; no partial import |
| Agent of another tenant uses our `ContractId`; a 60-night request | `404 CONTRACT_NOT_FOUND`; `400 VALIDATION_FAILED` (maximum 30 nights unless the owner sets more) |
| Data at 100×: 300 contracts × 10 room types × 365 days (1.1M rows), "Sharm, 7 nights" search | One query on `(TenantId, ContractId, RoomTypeCode, StayDate)` with `inArray` over the destination's contracts, grouped; rates loaded in one query for the same keys |
| Twice / parallel: two agents take the last allotment room for overlapping nights | Row locks serialise the conditional updates; one succeeds, the other `409 ALLOTMENT_EXHAUSTED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Allotments = pgTable("Allotments", {
  TenantId: uuid("TenantId").notNull(), ContractId: uuid("ContractId").notNull(), RoomTypeCode: text("RoomTypeCode").notNull(),
  StayDate: date("StayDate", { mode: "string" }).notNull(), Allotted: integer("Allotted").notNull(), Sold: integer("Sold").notNull().default(0),
  ReleaseDays: integer("ReleaseDays").notNull(), StopSale: boolean("StopSale").notNull().default(false),
}, (T) => [primaryKey({ columns: [T.TenantId, T.ContractId, T.RoomTypeCode, T.StayDate] }), check("AllotmentsSold", sql`${T.Sold} >= 0`)])

const LocalDate = (At: Date, Zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: Zone }).format(At)
const AddDays = (Day: string, N: number) => new Date(Date.parse(`${Day}T00:00:00Z`) + N * 86_400_000).toISOString().slice(0, 10)

export async function TakeAllotment(Tx: TTx, A: { TenantId: string; ContractId: string; RoomTypeCode: string; Arrival: string; Departure: string; Rooms: number; Nights: number; Zone: string; Now: Date }) {
  const Key = and(eq(Allotments.TenantId, A.TenantId), eq(Allotments.ContractId, A.ContractId), eq(Allotments.RoomTypeCode, A.RoomTypeCode))
  const [First] = await Tx.select({ ReleaseDays: Allotments.ReleaseDays }).from(Allotments).where(and(Key, eq(Allotments.StayDate, A.Arrival)))
  if (!First) throw new AppError("ALLOTMENT_EXHAUSTED", 409, { Dates: [A.Arrival] })
  if (A.Arrival < AddDays(LocalDate(A.Now, A.Zone), First.ReleaseDays)) throw new AppError("ALLOTMENT_RELEASED", 409)
  const Taken = await Tx.update(Allotments).set({ Sold: sql`${Allotments.Sold} + ${A.Rooms}` })
    .where(and(Key, gte(Allotments.StayDate, A.Arrival), lt(Allotments.StayDate, A.Departure), eq(Allotments.StopSale, false), sql`${Allotments.Sold} + ${A.Rooms} <= ${Allotments.Allotted}`))
    .returning({ StayDate: Allotments.StayDate })
  const Nights = Array.from({ length: A.Nights }, (_, I) => AddDays(A.Arrival, I))
  if (Taken.length !== Nights.length) {
    const Got = new Set(Taken.map((T) => T.StayDate))
    throw new AppError("ALLOTMENT_EXHAUSTED", 409, { Dates: Nights.filter((D) => !Got.has(D)) })
  }
}

export function SellNight(N: { NetMinor: bigint; SupplementsMinor: bigint; MarkupBps: bigint; MarkupFixedMinor: bigint }) {
  const Cost = N.NetMinor + N.SupplementsMinor
  const Markup = (Cost * N.MarkupBps + 5_000n) / 10_000n + N.MarkupFixedMinor
  return { CostMinor: Cost, MarkupMinor: Markup, SellMinor: Cost + Markup }
}
```

`Nights` is computed at the edge from the two dates and capped at 30; a thrown error rolls back the nights already taken; the release check reads `ReleaseDays` from the arrival row, so a contract with different release periods by season applies the right one. `en-CA` formats dates as `YYYY-MM-DD`, so the string comparison is a date comparison. Currency conversion happens before `SellNight` when net and selling currencies differ, with the stored rate.

## Verify

- [ ] `[M]` 20 parallel sales for the last allotment room on overlapping nights: one succeeds, `Sold` never exceeds `Allotted`.
- [ ] `[M]` An arrival inside the release period never takes allotment.
- [ ] `[M]` Changing a contract rate leaves sold bookings' per-night amounts unchanged.
- [ ] `[S]` A stay across a season change and the 31 December gala prices each night from its own rows.
- [ ] `[S]` Importing overlapping season rows fails as a whole.
- [ ] `[A]` With two contracts for one hotel, a sale falls back to the second when the first is exhausted, under parallel load.

## Pitfalls

- **Selling from the allotment after the release date** → the hotel has already resold the room → release check on the hotel's local date.
- **One price for the whole stay** → season changes and gala nights missed → price per night.
- **Live FX per request** → the same package shows a different EGP price every hour → dated FX rows chosen by the owner.

## Related

`domains/travel/supplier-bookings.md` · `domains/travel/tour-packages-departures.md` · `domains/travel/supplier-cancellation-penalties.md` · `domains/hospitality/room-inventory-rates.md` · `backend/data/effective-dating.md` · `backend/data/concurrency.md` · `domains/accounting/multi-currency.md`
