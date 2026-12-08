# Branch pricing

- **Situation:** the same product at different prices per branch or area (فرع المعادي غير فرع اكتوبر, tourist or mall branches, the online store), scheduled price changes ("الاسعار الجديدة من بكرة"), a price rise for every item after a currency move, branch managers setting their own prices, shelf labels to reprint, "the till charged the old price", "the branch is still on last month's price".
- **Skip when:** one price everywhere with no schedule (a `PriceMinor` column on the product is enough); B2B per-customer prices (`domains/commerce/b2b-price-lists-credit-terms.md`); customer-tier prices (`domains/commerce/customer-groups.md`).
- **Decision:** prices are append-only dated rows `ProductPrices (ProductId, ZoneId, BranchId, PriceMinor, EffectiveFrom)` at three scopes (base, price zone, branch); the price at an instant is the latest row with `EffectiveFrom <= Now` in the most specific scope that has one, where a row with `PriceMinor NULL` clears that scope back to the wider one; rows that are already effective are never edited, so every sold line is explainable. Scopes, rounding of bulk changes and who may set branch prices are the owner's rules; append-only rows, tenant and branch scope, and server-side resolution are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Base price plus a few branch overrides, changes effective immediately |
| Standard | Price zones, scheduled changes at Cairo midnight, bulk changes, shelf-label lists, branch-manager rights |
| Advanced | Hundreds of branches, competitor-driven repricing, price approval workflow, scale and ESL pushes |

## Rules

### Minimum — always, never cut

- `ProductPrices (Id, TenantId, ProductId, ZoneId, BranchId, PriceMinor, EffectiveFrom, CreatedBy, CreatedAt)`, `CHECK ("ZoneId" IS NULL OR "BranchId" IS NULL)`, `CHECK ("PriceMinor" IS NULL OR "PriceMinor" > 0)`, unique `(TenantId, ProductId, ZoneId, BranchId, EffectiveFrom) NULLS NOT DISTINCT` (PG15+), index `(TenantId, ProductId, EffectiveFrom DESC)`.
- Resolution is one function used by the POS, the storefront, price checkers and labels: branch row, else the branch's zone row, else base; each the latest with `EffectiveFrom <= Now`; `Now` injected. Lines snapshot the price and `PriceId` at scan or checkout (`domains/retail/pos-sale-flow.md`).
- A row whose `EffectiveFrom` has passed is never updated or deleted → `409 PRICE_ROW_LOCKED`; a correction is a new row effective now. A future row may be deleted (cancel a scheduled change).
- Price writes need `Prices.Edit`; a branch manager writes only `BranchId` rows of branches in his scope (`backend/auth/scoped-access.md`); another branch or tenant id → `404`. Every write is audited (`backend/data/audit-log.md`).
- Input at the edge: decimal string to piasters (`backend/data/money.md`), above zero and at most 15 digits, `EffectiveFrom` not more than 366 days ahead → else `400 VALIDATION_FAILED`.

### Standard — adds

- `Branches.PriceZoneId` groups branches (Cairo malls, Upper Egypt, Online); the online store is a branch of its own zone, so online and store prices use the same resolver (`domains/commerce/unified-pos-ecommerce.md`).
- Scheduled changes take a Cairo local date and become `EffectiveFrom` = that day's start from `DayBounds(Day, "Africa/Cairo")` (`backend/data/time-zones.md`), never a fixed `+02:00`.
- Bulk changes (`+12%` on a category) compute each new price with integer basis points and the owner's ending rule (default: half-up to the nearest 0.50 EGP), insert rows in chunks of 1,000 under one `PriceChangeBatches` id, and can be cancelled as a batch until effective.
- A branch override is bounded by the owner's band around the zone price (default ±15%) → `400 VALIDATION_FAILED` with `Code: "out_of_band"`; a price below the last cost needs `Pos.SellBelowCost`.
- Changing a base price lists the branches whose override hides it, so HQ can clear them with `PriceMinor NULL` rows; overrides never linger silently.
- Shelf-label list: products whose resolved price for a branch differs between today and tomorrow, generated the evening before; weighed products are pushed to scales (`domains/retail/weighted-barcode-items.md`).
- Tills cache the price list with a `PriceVersion` bumped on every committed change; offline sales follow `domains/restaurants/offline-pos.md`.

### Advanced — adds

- Price changes above a threshold go through `backend/workflows/approvals.md` before their rows are inserted.
- Electronic shelf labels updated from the same committed rows through the outbox.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Scan at exactly `EffectiveFrom` | New price (`EffectiveFrom <= Now`) |
| New prices "from tomorrow" set on the day Cairo moves clocks | `EffectiveFrom` from `DayBounds`, correct for the zone's offset that night |
| Basket open across the 00:00 change | Lines keep their scan-time price; new scans get the new one |
| Base raised 10%, branch 7 has an old override | Branch 7 keeps its override and appears in the "overrides hide this change" list until HQ clears it |
| Two admins schedule a price for one product, branch and instant | Unique key: the second gets `409 PRICE_ALREADY_SCHEDULED` |
| Admin edits yesterday's price row | `409 PRICE_ROW_LOCKED`; a new row from now is the fix |
| Branch manager sets a price for another branch, or another tenant's product | `404`, nothing written |
| Branch price 30% under the zone price, band ±15% | `400 VALIDATION_FAILED`, `Details: [{ Field: "PriceMinor", Code: "out_of_band" }]` |
| Bulk +12% on 129.90 with the 0.50 ending rule | 145.488 → 145.50 (14550 piasters), integers only |
| Data at 100×: 300 branches × 20,000 products, 500-line basket | No row per branch per product: zones plus overrides; one `DISTINCT ON` query with `inArray` over the basket's ids on `(TenantId, ProductId, EffectiveFrom DESC)`; tills read a cached list by `PriceVersion` |
| Twice / parallel: bulk batch submitted twice | `PriceChangeBatches` has a unique client key; the second returns the first batch, no duplicate rows |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ResolvePrices(Tx: TTx, TenantId: string, BranchId: string, ProductIds: string[], Now: Date) {
  if (ProductIds.length === 0) return new Map<string, { PriceMinor: bigint; PriceId: string; Source: string; EffectiveFrom: Date }>()
  const [Branch] = await Tx.select({ ZoneId: Branches.PriceZoneId }).from(Branches).where(and(eq(Branches.TenantId, TenantId), eq(Branches.Id, BranchId)))
  if (!Branch) throw new AppError("BRANCH_NOT_FOUND", 404)
  const Rank = sql<number>`CASE WHEN ${ProductPrices.BranchId} IS NOT NULL THEN 0 WHEN ${ProductPrices.ZoneId} IS NOT NULL THEN 1 ELSE 2 END`
  const Rows = await Tx.selectDistinctOn([ProductPrices.ProductId, Rank], {
    Id: ProductPrices.Id, ProductId: ProductPrices.ProductId, PriceMinor: ProductPrices.PriceMinor, EffectiveFrom: ProductPrices.EffectiveFrom, Rank: Rank.mapWith(Number),
  }).from(ProductPrices).where(and(
    eq(ProductPrices.TenantId, TenantId), inArray(ProductPrices.ProductId, ProductIds), lte(ProductPrices.EffectiveFrom, Now),
    or(eq(ProductPrices.BranchId, BranchId), Branch.ZoneId ? and(eq(ProductPrices.ZoneId, Branch.ZoneId), isNull(ProductPrices.BranchId)) : undefined, and(isNull(ProductPrices.ZoneId), isNull(ProductPrices.BranchId))),
  )).orderBy(ProductPrices.ProductId, Rank, desc(ProductPrices.EffectiveFrom))
  const Result = new Map<string, { PriceMinor: bigint; PriceId: string; Source: string; EffectiveFrom: Date }>()
  for (const R of Rows.sort((A, B) => A.Rank - B.Rank)) {
    if (Result.has(R.ProductId) || R.PriceMinor === null) continue
    Result.set(R.ProductId, { PriceMinor: R.PriceMinor, PriceId: R.Id, Source: ["Branch", "Zone", "Base"][R.Rank], EffectiveFrom: R.EffectiveFrom })
  }
  return Result
}

export async function ResolvePrice(Tx: TTx, TenantId: string, BranchId: string, ProductId: string, Now: Date) {
  const Price = (await ResolvePrices(Tx, TenantId, BranchId, [ProductId], Now)).get(ProductId)
  if (!Price) throw new AppError("PRICE_NOT_SET", 409, { ProductId })
  return Price
}
```

A `NULL` row is the latest of its scope, so it hides older rows of that scope and the loop falls through to the wider one. Zone and branch ids come from the session, never the request.

Other stacks: `DISTINCT ON` is Postgres; elsewhere use `ROW_NUMBER() OVER (PARTITION BY ProductId, Rank ORDER BY EffectiveFrom DESC) = 1`.

## Verify

- [ ] `[M]` Updating an effective price row fails; a new row from now changes the next scan only.
- [ ] `[M]` A branch user cannot read or write another branch's override (404).
- [ ] `[S]` A price scheduled for a Cairo date takes effect at local midnight in summer and winter.
- [ ] `[S]` Clearing a branch override with a `NULL` row returns that branch to the zone price.
- [ ] `[A]` A 500-line basket resolves in one price query under 20 ms on 6M price rows.

## Pitfalls

- **Overwriting `Products.Price` for a scheduled change** → history lost, old receipts unexplainable → dated rows.
- **One price row per branch per product** → millions of rows to update on each rise → zones plus overrides.
- **Price read on the client from a stale cache at payment** → charged price differs from scan → snapshot at scan on the server.
- **`EffectiveFrom` as a date string compared in UTC** → change lands at 02:00 or 03:00 Cairo → `DayBounds`.

## Related

`domains/retail/pos-sale-flow.md` · `domains/commerce/promotions-pricing-rules.md` · `domains/restaurants/menu-modifiers.md` · `backend/data/time-zones.md` · `backend/data/money.md` · `backend/auth/scoped-access.md` · `backend/data/audit-log.md`
