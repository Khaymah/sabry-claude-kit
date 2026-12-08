# Dead stock and stock aging

- **Situation:** "بضاعة راكدة", stock that has not sold in six months, slow-moving items, the age of what is on the shelf ("عمر المخزون"), how much money is tied up in old stock, an obsolescence provision the auditor asks for, deciding what to discount, return or move to another branch, "it says the item is new but the box is two years old".
- **Skip when:** generic aging buckets, bucket configuration and as-of rules (`backend/reporting/aging-buckets.md` owns those; this file adds how stock layers are built and what counts as dead); expiry-driven actions on batch items (`domains/inventory/batches-expiry.md`).
- **Decision:** the age of on-hand stock is computed as of a date by assigning the quantity on hand to the most recent inbound movements first (FIFO-assumed layers built from `Receive`, `Production` and, for branch aging, `TransferIn` rows), with any quantity no inbound row explains placed in an "unknown age" column; an item-branch is dead when it has stock, was first received more than N days ago and had no `Sale` movement in N days (default 180), and slow when its on-hand covers more than M days of its average sales (default 120); value per bucket is the stock value split by quantity; an obsolescence provision is a monthly journal entry to a contra-inventory account at the accountant's rates, never a change to `ValueMinor`. Thresholds, buckets and rates are defaults when the project has none; computing from movements as of a date and the provision as a separate entry are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A "not sold in 180 days" list per branch with quantity and value |
| Standard | Layer aging in buckets as of any date, slow-moving by coverage days, nightly snapshot, actions per item |
| Advanced | Obsolescence provision entries, dead-stock KPIs per buyer and supplier, rebalancing suggestions between branches |

## Rules

### Minimum — always, never cut

- Age comes from movements, never from `Products.CreatedAt` or the first receipt date; a fast seller received two years ago and again last week is not old stock.
- Dead = `Quantity > 0` as of D, first inbound more than N days before D, and no `Sale` movement in the N days up to D (dates in the tenant zone, `backend/data/time-zones.md`). Items first received within N days are "new", never dead.
- `N` and `M` are tenant settings: integers 30–1,095 → else `400 VALIDATION_FAILED`. Every query filters `TenantId` and the user's branches; another tenant's branch → `404`. Cost columns need `Inventory.ViewCost` (`backend/reporting/report-permissions.md`).
- Consigned-in stock is aged in its own section (it is not our money, `domains/inventory/consignment-stock.md`); negative rows go to a negative column, never into a bucket (`backend/reporting/aging-buckets.md`).

### Standard — adds

- Layers: inbound rows (`Delta > 0`, reasons `Receive`, `Production`; plus `TransferIn` for branch aging, excluded for company aging) sorted newest first with a running sum; each takes `min(its Delta, on hand − units already assigned)`; the rest of on hand is "unknown age" (opening stock migrated as an adjustment lands here, and is the first thing to fix).
- Value per bucket = `ValueMinor × bucket quantity ÷ on hand`, floored, with the remainder on the oldest bucket, so buckets sum to the item's value exactly (`backend/data/money.md`); value as of a past D is `SUM("TotalCostMinor")` up to D.
- Slow-moving: coverage days = on hand ÷ average daily sales over the last 90 sellable days (`domains/inventory/reorder-points.md` `DailySales`); coverage above `M` is slow; zero sales with stock is dead or new, never "infinite coverage" in a sort.
- A nightly job writes `StockAgingSnapshots(TenantId, AsOf, BranchId, VariantId, Bucket, Quantity, ValueMinor)` per branch under an advisory lock, upserting on `(TenantId, AsOf, BranchId, VariantId, Bucket)`; screens read snapshots, ad-hoc past dates compute on demand for one branch.
- Each dead item shows suggested actions: transfer to a branch that sells it (`domains/inventory/transfers.md`), return to the supplier if the agreement allows (`domains/inventory/supplier-returns.md`), markdown (`domains/commerce/promotions-pricing-rules.md`), or write-off (`domains/inventory/scrap-write-offs.md`); the report never acts by itself.

### Advanced — adds

- Obsolescence provision: rates per bucket are dated settings rows set by the accountant; each month the target provision = Σ bucket value × rate, and one entry posts the difference to the current provision balance (debit `InventoryProvisionExpense`, credit `InventoryProvision`, or the reverse) through `PostDocument` with `SourceType = 'InventoryProvision'`, `SourceId` = the month (`domains/accounting/general-ledger.md`, `domains/accounting/journal-entries.md`). Tax treatment of provisions: confirm with the owner's accountant.
- Rebalancing: dead in branch A while selling in branch B produces a draft transfer suggestion (`domains/inventory/branch-replenishment.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| On hand 30; receipts of 100 two years ago and 20 last week | Layers: 20 aged 7 days, 10 aged ~730 days |
| On hand 50, inbound rows explain only 35 (opening balance migrated) | 35 in their buckets, 15 in "unknown age"; flagged for data cleanup |
| Item received 40 days ago, never sold, `N` 180 | "New", not dead |
| Item received 300 days ago, last sale 200 days ago, on hand 12 | Dead |
| Value 10,000 split 1 / 1 / 1 units across three buckets | 3,333, 3,333 and 3,334 on the oldest bucket; sum exact |
| As-of date 31 December requested in March | On hand and value from movements up to 31 Dec end in Cairo, not today's levels |
| Branch outside the user's list, or another tenant's | `404` |
| `N` = 5 or 5,000 in settings | `400 VALIDATION_FAILED` |
| Data at 100× (200,000 SKUs × 40 branches, 60M movements) | Nightly per-branch set-based query using index `StockMovements (TenantId, BranchId, ProductId, CreatedAt)` on inbound rows only; screens read `StockAgingSnapshots`; no per-SKU queries |
| Twice / parallel: nightly job retried or run twice | Advisory lock per tenant; upsert on the snapshot key gives the same rows |
| Twice / parallel: provision entry posted twice for the same month | Unique `(TenantId, SourceType, SourceId, Purpose)` in the ledger: the second is "already posted" |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function AgingLayers(Tx: Tx, TenantId: string, BranchId: string, AsOf: string, Zone: string) {
  const { End } = DayBounds(AsOf, Zone)
  return Tx.execute<{ ProductId: string; AgeDays: number | null; Quantity: string }>(sql`
    WITH OnHand AS (
      SELECT "ProductId", SUM("Delta") AS "Q" FROM "StockMovements"
      WHERE "TenantId" = ${TenantId} AND "BranchId" = ${BranchId} AND "CreatedAt" < ${End}
      GROUP BY "ProductId" HAVING SUM("Delta") > 0
    ), Inb AS (
      SELECT M."ProductId", M."Delta", (${AsOf}::date - (M."CreatedAt" AT TIME ZONE ${Zone})::date) AS "AgeDays",
        SUM(M."Delta") OVER (PARTITION BY M."ProductId" ORDER BY M."CreatedAt" DESC, M."Id" DESC) - M."Delta" AS "Before"
      FROM "StockMovements" M JOIN OnHand O ON O."ProductId" = M."ProductId"
      WHERE M."TenantId" = ${TenantId} AND M."BranchId" = ${BranchId} AND M."CreatedAt" < ${End}
        AND M."Delta" > 0 AND M."Reason" IN ('Receive', 'Production', 'TransferIn')
    ), Layers AS (
      SELECT I."ProductId", I."AgeDays", LEAST(I."Delta", O."Q" - I."Before") AS "Quantity"
      FROM Inb I JOIN OnHand O ON O."ProductId" = I."ProductId" WHERE I."Before" < O."Q"
    )
    SELECT "ProductId", "AgeDays", "Quantity"::text AS "Quantity" FROM Layers
    UNION ALL
    SELECT O."ProductId", NULL, (O."Q" - COALESCE(SUM(L."Quantity"), 0))::text FROM OnHand O LEFT JOIN Layers L ON L."ProductId" = O."ProductId"
    GROUP BY O."ProductId", O."Q" HAVING O."Q" - COALESCE(SUM(L."Quantity"), 0) > 0`)
}
```

`AgeDays = null` is the "unknown age" remainder. The caller maps ages to the tenant's buckets (`backend/reporting/aging-buckets.md`) and splits each item's value as of D across them with the floor-plus-remainder rule. This full-history form runs in the nightly job for one branch at a time; the `OnHand` sum starts from the nearest `StockSnapshots` row when the ledger has them. The SQL was run on PostgreSQL 16 with untyped parameters: the 100-two-years-ago / 20-last-week item gives 20 at 7 days and 10 at 730 days, and the migrated item gives 35 dated plus 15 with `AgeDays = null`.

Other stacks: ERPNext's "Stock Ageing" report uses the same FIFO-assumed queue over stock ledger entries; Odoo computes it from valuation layers. Both match this when the costing is FIFO.

## Verify

- [ ] `[M]` An item received long ago but also last week shows its recent units as young.
- [ ] `[M]` An item first received within `N` days is never listed as dead.
- [ ] `[S]` Bucket quantities sum to on hand (including "unknown age"); bucket values sum to `ValueMinor` exactly.
- [ ] `[S]` Aging as of a past date matches movements up to that date, not today's levels.
- [ ] `[A]` Running the provision twice for one month posts one entry; changing rates posts only the difference next month.

## Pitfalls

- **Age from the product's creation or first receipt** → best sellers flagged as dead → layers from recent inbound movements.
- **Provision written into `ValueMinor`** → average cost drops and margins inflate on the next sale → contra account entry.
- **Dropping unexplained quantity** → buckets do not add up to stock → "unknown age" column.
- **Computing aging live for all SKUs on every page view** → minutes-long reports → nightly snapshots.

## Related

`backend/reporting/aging-buckets.md` · `domains/inventory/stock-ledger.md` · `domains/inventory/inventory-valuation.md` · `domains/inventory/reorder-points.md` · `domains/inventory/scrap-write-offs.md` · `domains/inventory/supplier-returns.md` · `domains/accounting/general-ledger.md` · `backend/reporting/report-permissions.md`
