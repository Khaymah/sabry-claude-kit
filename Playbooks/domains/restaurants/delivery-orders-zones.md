# Restaurant delivery orders and zones

- **Situation:** the restaurant's own delivery (our website, app, WhatsApp or phone orders, our riders): which branch serves an address, delivery fee and minimum order by area (المنطقة دي التوصيل بكام), "مش بنوصل للمكان ده", busy branch at iftar, last order time, cash on delivery with change ("معاك فكة 500؟"), the customer changes the address after ordering.
- **Skip when:** orders come through an aggregator that delivers (`domains/restaurants/aggregator-orders.md`); parcel pricing tables in general (`domains/logistics/zones-pricing.md` owns the rate engine); rider timing and batching (`domains/logistics/food-delivery-dispatch.md`).
- **Decision:** the server chooses the serving branch from the customer's map pin by branch delivery polygons (covering point, accepting branch, highest priority, then nearest), never the client; the fee comes from a zones-pricing quote and the minimum order from the zone row, both snapshotted on the order with the branch, promise time and address, and items are priced at that branch's delivery channel prices; a busy or closing branch stops accepting by state, and spill-over to another branch happens only where that branch's zone also covers the pin and the owner enabled it. Zones, fees, minimums, cut-offs and codes are the owner's or the project's when stated; server-side branch choice and pricing, snapshots and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One branch, areas from a list with fixed fees, phone orders entered by staff |
| Standard | Map pins, polygons per branch, minimum order, quotes, busy mode, cut-off, COD with change |
| Advanced | Many branches with spill-over, time-based fees, iftar scheduling, ETA learned per zone |

## Rules

### Minimum — always, never cut

- The client sends the pin (or a saved address id) and items; branch, fee, minimum and item prices are computed on the server, and any of them in the body is ignored.
- `BranchDeliveryZones (TenantId, BranchId, Area geography(Polygon), Priority, MinOrderMinor, RateVersionId, MaxPromiseMin, Active)` with a GiST index; a pin outside every active zone → `409 OUT_OF_SERVICE_AREA` (`domains/logistics/zones-pricing.md`).
- The order stores `BranchId`, `ZoneId`, `DeliveryFeeMinor` with its quote lines, `MinOrderMinor`, the address snapshot (pin, text, building, floor, apartment, landmark) and `PromisedBy`; later zone or fee changes never touch it.
- Minimum order compares the item subtotal after restaurant-funded discounts and before the fee; below it → `409 BELOW_MINIMUM_ORDER` with the missing amount.
- Delivery orders use `Type = 'Delivery'`, the branch's `Delivery` channel prices (`domains/restaurants/menu-modifiers.md`), no service charge unless a dated rule says so; the fee is its own line with VAT per the accountant's dated rule.
- Bounds at the edge: coordinates valid and inside the tenant's service box, address fields 1–200 characters, phone via `NormalizePhone`, items 1–50 lines; quote endpoint rate-limited per customer and IP.

### Standard — adds

- A branch accepts delivery when open, `DeliveryAccepting` is on and now is before its cut-off (`ClosesAt − MaxPromiseMin`); busy mode either adds prep minutes to the promise or stops acceptance, by branch setting.
- Quotes (`Quotes` of `domains/logistics/zones-pricing.md`) carry branch, fee, minimum and promise; placing the order with an expired or changed quote → `409 QUOTE_EXPIRED` with a fresh one.
- COD: `CashTenderMinor` (what the customer will pay with) is stored so the rider brings change; the cash goes to the rider's wallet, not the branch drawer (`domains/logistics/driver-cash-wallets.md`); first-time or flagged COD phones get a confirmation step (`domains/commerce/cod-order-confirmation.md`).
- Address change after placing: re-resolve and re-quote; same branch → fee difference shown and accepted by the customer; different branch after kitchen send → `409 ADDRESS_CHANGE_NOT_ALLOWED` (cancel and re-order is the staff's call).
- Ramadan: per-date rows can stop new delivery orders in a window around maghrib or add prep minutes, set by the owner each year.

### Advanced — adds

- Spill-over: when the chosen branch is busy, the next covering branch by priority is used only if `SpillOverAllowed` and its own promise fits; the customer sees the promise of the branch that will cook.
- Fees by time (night, Friday) come from the rate version's surcharges evaluated at the promise time in `Africa/Cairo` (`domains/logistics/zones-pricing.md`).
- Promise minutes per zone learned from delivered orders (median prep + ride by hour), stored daily, never computed per request.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Pin inside both Maadi and Zahraa zones | Highest priority, then nearest branch; the same pin always resolves the same way |
| Pin in the desert road outside every polygon | `409 OUT_OF_SERVICE_AREA`; no order, no zero fee |
| Subtotal 140.00, zone minimum 150.00 | `409 BELOW_MINIMUM_ORDER` with 10.00 missing in `Details` |
| Order at 23:40, branch closes 00:00, promise 45 minutes | Past cut-off (23:15): not accepted; the next covering open branch is offered if spill-over is on |
| Maadi busy at iftar, Zahraa covers the pin and allows spill-over | Order placed at Zahraa with Zahraa's promise and prices |
| Customer pays COD with a 500.00 note on a 337.50 order | `CashTenderMinor` 500.00 stored; rider brings 162.50 change; cash recorded on the rider's wallet |
| Customer edits the address to another branch's area after the kitchen started | `409 ADDRESS_CHANGE_NOT_ALLOWED`; staff decide |
| Body posts `BranchId` of a closed branch or `DeliveryFeeMinor: 0` | Ignored; branch and fee resolved by the server |
| Saved address id belonging to another customer or tenant | `404 ADDRESS_NOT_FOUND` |
| Data at 100×: 200 branches, 1,500 zone polygons, 50 quotes/s at iftar | One indexed `ST_Covers` query filtered by tenant per quote; routing distance cached per (origin cell, destination cell); branch states cached for seconds |
| Twice / parallel: the app submits the same order twice | Unique `(TenantId, QuoteId)` on orders plus `Idempotency-Key`: the second returns the first order |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ResolveServingBranch(TenantId: string, Lat: number, Lng: number, Now: Date) {
  if (!(Lat >= 21 && Lat <= 32 && Lng >= 24 && Lng <= 37)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Location", Code: "out_of_range" }])
  const Point = sql`ST_SetSRID(ST_MakePoint(${Lng}, ${Lat}), 4326)::geography`
  const Rows = await db.execute<{ ZoneId: string; BranchId: string; MinOrderMinor: string; RateVersionId: string; MaxPromiseMin: number }>(sql`
    SELECT Z."Id" AS "ZoneId", Z."BranchId", Z."MinOrderMinor", Z."RateVersionId", Z."MaxPromiseMin"
    FROM "BranchDeliveryZones" Z
    JOIN "Branches" B ON B."Id" = Z."BranchId" AND B."TenantId" = Z."TenantId"
    WHERE Z."TenantId" = ${TenantId} AND Z."Active" AND ST_Covers(Z."Area", ${Point})
      AND B."DeliveryAccepting" AND ${Now.toISOString()}::timestamptz < B."TodayClosesAt" - make_interval(mins => Z."MaxPromiseMin")
    ORDER BY Z."Priority" DESC, ST_Distance(B."Location", ${Point}), Z."Id"
    LIMIT 1`)
  const Hit = Rows[0]
  if (!Hit) throw new AppError("OUT_OF_SERVICE_AREA", 409)
  return { ...Hit, MinOrderMinor: BigInt(Hit.MinOrderMinor) }
}
```

The box is Egypt's for an Egypt-only tenant; use the tenant's stored service box otherwise. `TodayClosesAt` is the branch's closing instant for its current business date, maintained from its hours (`backend/data/time-zones.md`), so a branch open past midnight compares correctly. A pin inside a zone of a branch that stopped accepting falls through to the next covering branch only because this query filters accepting branches; when spill-over is off, run it without that filter and answer `409 BRANCH_NOT_ACCEPTING`. The fee is then priced by `PriceDelivery` of `domains/logistics/zones-pricing.md` with the zone's `RateVersionId`.

## Verify

- [ ] `[M]` A pin outside all zones is rejected; a client-sent branch or fee is ignored.
- [ ] `[M]` Changing a zone's fee leaves placed orders unchanged.
- [ ] `[S]` Minimum order is checked on the item subtotal before the fee, at the exact boundary.
- [ ] `[S]` After cut-off the branch stops accepting while dine-in stays open.
- [ ] `[A]` With spill-over on, a busy branch's pin goes to the next covering branch with that branch's promise.

## Pitfalls

- **Branch chosen in the app** → orders sent to closed or far branches → server resolves from the pin.
- **Zones as governorate names** → half of Nasr City priced like the far end → polygons.
- **Minimum order including the delivery fee** → customers reach the minimum by paying a fee → item subtotal only.
- **COD cash posted to the branch drawer** → every shift short, rider wallet long → rider wallet.

## Related

`domains/logistics/zones-pricing.md` · `domains/logistics/food-delivery-dispatch.md` · `domains/logistics/driver-cash-wallets.md` · `domains/maps/geocoding-distance.md` · `domains/restaurants/pos-orders.md` · `domains/commerce/cod-order-confirmation.md`
