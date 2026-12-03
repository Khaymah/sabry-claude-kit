# Flash sales

- **Situation:** limited-time deals ("عرض لمدة ساعة", White Friday, 11.11), "only 100 units at this price", a countdown, thousands of visitors at the start minute, max 2 per customer, bots and resellers buying everything, "the sale started late", "I paid the sale price after it ended", COD fake orders during the sale.
- **Skip when:** ordinary dated offers without a unit cap or a traffic spike (`domains/commerce/promotions-pricing-rules.md`); a launch where people order before stock exists (`domains/commerce/pre-orders-backorders.md`).
- **Decision:** a flash sale item is a row with its own sale price, window and `UnitsCap`; units at the sale price are claimed by one guarded relative update (`UnitsSold + n <= UnitsCap` within the window at the server's `Now`) plus a guarded per-buyer counter, both inside the checkout transaction alongside the normal stock reservation, so the cap, the per-customer limit and stock can never be exceeded; the window is enforced by the `WHERE`, never by a cron flipping a status. Caps, limits, COD rules and codes are the owner's settings.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few items with a cap, modest traffic, one sale at a time |
| Standard | Per-customer limits, short reservations, COD rules, sale pages under a traffic spike |
| Advanced | Tens of thousands of visitors in the first minute: waiting room, bucketed counters, bot defence |

## Rules

### Minimum — always, never cut

- Claiming sale units is one `UPDATE "FlashSaleItems" SET "UnitsSold" = "UnitsSold" + $n WHERE … AND "StartsAt" <= $Now AND $Now < "EndsAt" AND "UnitsSold" + $n <= "UnitsCap" RETURNING "SalePriceMinor"`; `CHECK ("UnitsSold" BETWEEN 0 AND "UnitsCap")`. The line is priced from what this statement returns, never from the client's countdown or cart.
- The cap is separate from stock: the stock reservation still runs with its own guard (`domains/inventory/reservations.md`); either failing rolls back both.
- A variant cannot be in two overlapping sales: `EXCLUDE USING gist ("TenantId" WITH =, "VariantId" WITH =, tstzrange("StartsAt", "EndsAt") WITH &&)` (needs `CREATE EXTENSION btree_gist`), otherwise one claim would raise two counters.
- Window times are `timestamptz` converted from the admin's Cairo wall time with the zone rules (`Africa/Cairo` has DST), `Now` injected (`backend/data/time-zones.md`).
- Quantity per line validated at the edge (1–10 by default) → `400 VALIDATION_FAILED`; the sale item and variant are loaded through the tenant filter.

### Standard — adds

- Per-buyer limit: `FlashSaleClaims(TenantId, SaleItemId, BuyerKey, Units)` upserted with `ON CONFLICT DO UPDATE … WHERE "Units" + $n <= limit`; no row → `409 FLASH_SALE_LIMIT_REACHED`. `BuyerKey` is a UUIDv5 of tenant + `NormalizePhone(phone)` (`domains/egypt/phone-numbers.md`) for every buyer: the account's verified phone, or the guest's checkout phone; never the customer id, so a fresh account or a guest checkout with the same phone does not reset the limit.
- Codes: before or after the window → `409 FLASH_SALE_NOT_ACTIVE`; cap reached → `409 FLASH_SALE_SOLD_OUT`; if the owner lets the item continue at its normal price, checkout returns `409 PRICE_CHANGED` with new totals instead (`domains/commerce/cart-checkout.md`).
- Reservations during a sale are short (default 10 minutes); an expired or cancelled unpaid order gives units back to the cap and the buyer's claim with guarded decrements, only while the sale is still running; after it ends, units return to stock only.
- COD during a sale is a tenant setting: default allowed only after confirmation (`domains/commerce/cod-order-confirmation.md`), and sale items feed the risk rules (`domains/commerce/order-fraud-risk.md`), because fake COD orders lock the capped units and are refused at the door; an unconfirmed order's units return to the cap at its deadline.
- Sale items are non-stackable with coupons and item promotions unless the owner says otherwise.
- Sale and product pages are served from cache/CDN with stock shown as "available / sold out" from a counter cache refreshed every few seconds; only add-to-cart and checkout hit the database. A `/time` endpoint gives the server clock for the countdown.
- Add-to-cart and checkout are rate-limited per IP and per buyer key (`backend/reliability/rate-limit.md`); overload returns `503 OVERLOADED` with `Retry-After`, never a timeout that makes users click again.

### Advanced — adds

- Waiting room: visitors get a signed, time-limited admission token in arrival order; checkout requires a valid token, admitting at the rate the database sustains.
- Hot counters split into N buckets (`UnitsCap` divided across bucket rows, chosen by hash, summed for display) (`backend/data/concurrency.md` Advanced).
- Bot signals (accounts created minutes before, same address or card across buyers) push orders to manual review before shipping.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Checkout at 20:00:00.300 for a sale starting 20:00 | `StartsAt <= $Now` passes; no dependency on a job having flipped a flag |
| Order submitted at 21:00:02 for a sale that ended 21:00 with the sale price in the cart | `409 FLASH_SALE_NOT_ACTIVE` (or `PRICE_CHANGED` at normal price); never charged the sale price |
| 100 units cap, 5,000 checkouts in the first minute | Exactly 100 units claimed; the rest `409 FLASH_SALE_SOLD_OUT`; `UnitsSold` never 101 |
| Limit 2 per customer, buyer orders 2 then 1 more from a new guest checkout with the same phone | Same `BuyerKey` → `409 FLASH_SALE_LIMIT_REACHED` |
| Card payment abandoned, reservation expires at 20:12 while the sale runs | Units return to the cap and the buyer's claim; another buyer can take them |
| Admin creates a second sale for the same variant overlapping the first | Exclusion constraint violation → `409 FLASH_SALE_OVERLAP`; nothing saved |
| Sale item id of another tenant in the admin edit URL | `404 FLASH_SALE_NOT_FOUND` |
| Data at 100× (50,000 visitors in the first minute, 2,000 checkouts/s attempted) | CDN serves pages; rate limit sheds load with `503` + `Retry-After`; the counter row is held one statement per checkout (about 1–2 ms); above that, waiting room or buckets |
| Twice / parallel: the same buyer double-clicks "Place order" | Idempotency key returns the first order (`backend/reliability/idempotency.md`); the claim is counted once |
| Twice / parallel: the same buyer in two tabs with different keys | Both claims hit the per-buyer guard; the sum never exceeds the limit |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const FlashSaleItems = pgTable("FlashSaleItems", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  SaleId: uuid("SaleId").notNull(),
  VariantId: uuid("VariantId").notNull(),
  SalePriceMinor: bigint("SalePriceMinor", { mode: "bigint" }).notNull(),
  UnitsCap: integer("UnitsCap").notNull(),
  UnitsSold: integer("UnitsSold").notNull().default(0),
  PerCustomerLimit: integer("PerCustomerLimit").notNull(),
  StartsAt: timestamp("StartsAt", { withTimezone: true }).notNull(),
  EndsAt: timestamp("EndsAt", { withTimezone: true }).notNull(),
}, (T) => [check("FlashUnitsWithinCap", sql`${T.UnitsSold} BETWEEN 0 AND ${T.UnitsCap}`)])

export const FlashSaleClaims = pgTable("FlashSaleClaims", {
  TenantId: uuid("TenantId").notNull(),
  SaleItemId: uuid("SaleItemId").notNull(),
  BuyerKey: uuid("BuyerKey").notNull(),
  Units: integer("Units").notNull(),
}, (T) => [primaryKey({ columns: [T.TenantId, T.SaleItemId, T.BuyerKey] }), check("FlashClaimPositive", sql`${T.Units} >= 0`)])

export async function ClaimFlashUnits(Tx: TTx, TenantId: string, VariantId: string, BuyerKey: string, Units: number, Now: Date) {
  if (!Number.isSafeInteger(Units) || Units < 1 || Units > 10) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Quantity", Code: "out_of_range", Params: { Max: 10 } }])
  const [Item] = await Tx.update(FlashSaleItems).set({ UnitsSold: sql`${FlashSaleItems.UnitsSold} + ${Units}` })
    .where(and(eq(FlashSaleItems.TenantId, TenantId), eq(FlashSaleItems.VariantId, VariantId),
      sql`${FlashSaleItems.StartsAt} <= ${Now.toISOString()}::timestamptz AND ${Now.toISOString()}::timestamptz < ${FlashSaleItems.EndsAt}`,
      sql`${FlashSaleItems.UnitsSold} + ${Units} <= ${FlashSaleItems.UnitsCap}`))
    .returning({ Id: FlashSaleItems.Id, SalePriceMinor: FlashSaleItems.SalePriceMinor, PerCustomerLimit: FlashSaleItems.PerCustomerLimit })
  if (!Item) {
    const [Live] = await Tx.select({ Id: FlashSaleItems.Id }).from(FlashSaleItems)
      .where(and(eq(FlashSaleItems.TenantId, TenantId), eq(FlashSaleItems.VariantId, VariantId), sql`${FlashSaleItems.StartsAt} <= ${Now.toISOString()}::timestamptz AND ${Now.toISOString()}::timestamptz < ${FlashSaleItems.EndsAt}`))
    throw new AppError(Live ? "FLASH_SALE_SOLD_OUT" : "FLASH_SALE_NOT_ACTIVE", 409)
  }
  if (Units > Item.PerCustomerLimit) throw new AppError("FLASH_SALE_LIMIT_REACHED", 409, { Limit: Item.PerCustomerLimit })
  const Claimed = await Tx.insert(FlashSaleClaims).values({ TenantId, SaleItemId: Item.Id, BuyerKey, Units })
    .onConflictDoUpdate({
      target: [FlashSaleClaims.TenantId, FlashSaleClaims.SaleItemId, FlashSaleClaims.BuyerKey],
      set: { Units: sql`${FlashSaleClaims.Units} + ${Units}` },
      setWhere: sql`${FlashSaleClaims.Units} + ${Units} <= ${Item.PerCustomerLimit}`,
    })
    .returning({ Units: FlashSaleClaims.Units })
  if (Claimed.length === 0) throw new AppError("FLASH_SALE_LIMIT_REACHED", 409, { Limit: Item.PerCustomerLimit })
  return { SaleItemId: Item.Id, UnitPriceMinor: Item.SalePriceMinor }
}
```

Called inside the place-order transaction before the stock reservation; any later throw rolls the cap and the claim back. The re-read on failure only chooses between `NOT_ACTIVE` and `SOLD_OUT`. The exclusion constraint from the rules lives in the migration.

Other stacks: the same two conditional statements in any ORM; Redis `DECR` counters are a cache for display, never the cap.

## Verify

- [ ] `[M]` 1,000 parallel claims on a cap of 100 leave `UnitsSold = 100` and 100 orders.
- [ ] `[M]` A checkout one second after `EndsAt` never gets the sale price.
- [ ] `[S]` A buyer with limit 2 cannot exceed it across accounts sharing a phone.
- [ ] `[S]` An expired unpaid reservation during the sale gives the units back to the cap exactly once.
- [ ] `[A]` Load test at 10× expected traffic keeps checkout p95 under the budget or sheds with `503`.

## Pitfalls

- **Status flipped by a cron at start time** → sale starts late or ends late → window in the `WHERE`.
- **Cap enforced by reading `UnitsSold` first** → 103 sold of 100 → guarded relative update.
- **Limit per account only** → one person, ten accounts → buyer key from the verified phone.
- **Live stock count on every page view** → database melts at minute one → cached counters, database only at checkout.

## Related

`backend/data/concurrency.md` · `domains/inventory/reservations.md` · `domains/commerce/promotions-pricing-rules.md` · `domains/commerce/cart-checkout.md` · `backend/reliability/rate-limit.md` · `backend/auth/otp.md`
