# Branch replenishment from a warehouse

- **Situation:** stores refilled from a central warehouse ("تمويل الفروع من المخزن الرئيسي", "طلبيات الفروع"), daily or weekly store orders, min/max per store, the warehouse does not have enough for every store, ship in full cartons, "the branch ordered the same item again while the last transfer is on the road", the warehouse's own purchasing based on what stores pull, moving dead stock from one store to another that sells it.
- **Skip when:** each store buys directly from suppliers (`domains/inventory/reorder-points.md` per store); one location only; online orders choosing a warehouse (`domains/inventory/multi-warehouse-allocation.md`).
- **Decision:** a nightly job per replenishment route (warehouse → store) computes each store-variant's need as target minus (store available + in transit + draft transfers), rounded up to the shipping pack, only for items below their reorder point; when the warehouse's available stock (minus reservations and its own buffer) cannot cover all stores, it allocates proportionally to need in whole packs and gives leftover packs to the stores with the fewest days of cover; the result is one draft transfer per route and run, which a person approves and sends through `domains/inventory/transfers.md`. Parameters the owner or planner sets win over computed ones; never shipping reserved stock, never counting draft and in-transit quantities twice, and one draft per route per run are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Manual min/max per store, a "below min" list turned into a transfer by hand |
| Standard | Nightly suggestions per route with in-transit netting, pack rounding, fair-share allocation, draft transfers |
| Advanced | Forecast-driven targets, store-to-store rebalancing, warehouse purchasing from store pull, delivery schedules per store |

## Rules

### Minimum — always, never cut

- A store's need nets everything already coming: `Covered = (Quantity − Reserved) + in transit to the store (transfer lines sent, not received or cancelled) + quantities on draft or approved transfers not yet sent`. Missing any of these orders the same item every night.
- The warehouse ships only `Quantity − Reserved − WarehouseBuffer` (the buffer keeps stock for online orders and walk-ins, owner setting per variant or category); reserved units are never suggested.
- Quantities are integers in base units; `Min`/`Max` per `(TenantId, BranchId, VariantId)` are 0–10,000,000 with `Min <= Max` → else `400 VALIDATION_FAILED`. Every query and the job payload carry `TenantId`; a branch of another tenant or outside the planner's list → `404`.
- Suggestions never move stock. Only sending the approved transfer does, with its guarded decrement (`domains/inventory/transfers.md`).

### Standard — adds

- `ReplenishmentRoutes(TenantId, SourceBranchId, DestBranchId, LeadTimeDays, ReviewDays, IsActive)`, one active source per store and variant group.
- Target: manual `Max` when set; else `ceil(Demand × (LeadTimeDays + ReviewDays)) + SafetyStock`, with demand from the store's daily sales on sellable days (`domains/inventory/reorder-points.md`, `domains/inventory/demand-forecast-simple.md`). Reorder point: `Min` or `ceil(Demand × LeadTimeDays) + SafetyStock`.
- Need = `Target − Covered`, rounded up to the ship pack (`ProductUnits` row flagged for transfers, `backend/data/units-of-measure.md`); needs below one pack after rounding down the allocation are dropped.
- Shortage: if Σ needs > warehouse available, each store gets `floor(Available × Need ÷ TotalNeed ÷ Pack) × Pack`; leftover packs go one by one to the store with the lowest days of cover (available ÷ demand), ties by branch id. Store priority (flagship first) is an owner option, stored on the route.
- Output: one draft transfer per `(TenantId, RunDate, SourceBranchId, DestBranchId)` (unique), lines per variant; a rerun of the same night replaces lines of drafts still in `Draft`, never of approved ones.
- Approval re-checks the warehouse's current available stock and trims lines that no longer fit (shown to the approver) before sending, so a send rarely fails with `OUT_OF_STOCK`.
- The warehouse's own purchasing demand is what stores pull (`TransferOut` from it), not its walk-in sales alone; feed that to its reorder points.
- The job holds an advisory lock per tenant and route, works set-based per route, and writes a run row with counts (`backend/workflows/scheduled-jobs.md`).

### Advanced — adds

- Store-to-store rebalancing: dead stock in one store (`domains/inventory/dead-stock-aging.md`) and need in another produce a suggested transfer between them when the store route allows it.
- Delivery days per store (Sunday and Wednesday): suggestions only on the day before a delivery, with review days set to the gap.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Store target 48, available 10, 24 in transit, pack 12 | Need 14 → rounded to 24 |
| Same store, a draft transfer of 24 already exists for that item | Covered 58 ≥ target → no new line |
| Warehouse available 60 after reservations and buffer; needs 48, 36, 24 (pack 12) | Proportional: 24, 12, 12 (=48); 12 left → store with lowest cover; total 60 |
| Warehouse 100 on hand, 70 reserved for online orders, buffer 10 | Ships at most 20 |
| Item discontinued or route inactive | Excluded and listed separately |
| Job runs twice the same night | Unique per route and run date; `Draft` lines replaced, same numbers |
| Planner of tenant A requests suggestions for tenant B's branch | `404` |
| Approval two hours later; warehouse sold 30 meanwhile | Lines trimmed to what is available now; approver sees the trim |
| Data at 100× (1 warehouse, 300 stores, 20,000 SKUs = 6M pairs) | One set-based statement per route reading `DailySales` by `(TenantId, BranchId, Day)` and open transfer lines by partial index on unsent/unreceived status; allocation done with window functions per variant; no per-SKU queries |
| Twice / parallel: two planners approve the same draft | Guarded `Draft → Approved` update: one wins, the other gets `409 INVALID_STATE` |
| `Min` 50 with `Max` 20 | `400 VALIDATION_FAILED` with `Details` on `MinQuantity` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function AllocateRoute(Tx: Tx, TenantId: string, SourceBranchId: string, RunDate: string) {
  await Tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"Replenish:" + TenantId + ":" + SourceBranchId}, 0))`)
  return Tx.execute<{ DestBranchId: string; VariantId: string; Allocated: string }>(sql`
    WITH Need AS (
      SELECT P."DestBranchId", P."VariantId", P."PackSize", P."CoverDays",
        CEIL(GREATEST(P."Target" - P."Covered", 0)::numeric / P."PackSize") * P."PackSize" AS "Need"
      FROM "ReplenishmentPosition" P
      WHERE P."TenantId" = ${TenantId} AND P."SourceBranchId" = ${SourceBranchId} AND P."Covered" < P."ReorderPoint"
    ), Src AS (
      SELECT S."ProductId" AS "VariantId", GREATEST(S."Quantity" - S."Reserved" - COALESCE(B."Buffer", 0), 0) AS "Avail"
      FROM "StockLevels" S LEFT JOIN "WarehouseBuffers" B ON B."TenantId" = S."TenantId" AND B."BranchId" = S."BranchId" AND B."VariantId" = S."ProductId"
      WHERE S."TenantId" = ${TenantId} AND S."BranchId" = ${SourceBranchId}
    ), Base AS (
      SELECT N.*, S."Avail", SUM(N."Need") OVER (PARTITION BY N."VariantId") AS "TotalNeed",
        CASE WHEN SUM(N."Need") OVER (PARTITION BY N."VariantId") <= S."Avail" THEN N."Need"
             ELSE FLOOR(S."Avail" * N."Need" / SUM(N."Need") OVER (PARTITION BY N."VariantId") / N."PackSize") * N."PackSize" END AS "Share"
      FROM Need N JOIN Src S ON S."VariantId" = N."VariantId" WHERE N."Need" > 0
    ), Ranked AS (
      SELECT B.*, ROW_NUMBER() OVER (PARTITION BY B."VariantId" ORDER BY B."Share" >= B."Need", B."CoverDays", B."DestBranchId") AS "Rank",
        FLOOR((B."Avail" - SUM(B."Share") OVER (PARTITION BY B."VariantId")) / B."PackSize") AS "LeftPacks"
      FROM Base B
    )
    SELECT "DestBranchId", "VariantId",
      ("Share" + CASE WHEN "TotalNeed" > "Avail" AND "Rank" <= "LeftPacks" AND "Share" < "Need" THEN "PackSize" ELSE 0 END)::text AS "Allocated"
    FROM Ranked`)
}
```

`ReplenishmentPosition` is a tenant-filtered view per `(SourceBranchId, DestBranchId, VariantId)` of target, reorder point, covered (available + in transit + unsent transfer lines), ship pack and days of cover, built like `ReorderPosition` in `reorder-points.md`. Leftover packs go one per store, lowest cover first; this assumes one pack size per variant on the route, which the ship-pack rule guarantees. The caller writes the rows with `Allocated > 0` as draft transfer lines with the unique run key. The allocation SQL was run on PostgreSQL 16: available 60 with needs 48, 36, 24 and pack 12 gives 24, 24 (lowest cover) and 12.

Other stacks: retail ERPs call this "DC replenishment" or "store allocation"; whatever computes it, keep the netting of in-transit and draft transfers and the whole-pack fair share.

## Verify

- [ ] `[M]` An item with a sent-not-received transfer covering its target gets no new suggestion.
- [ ] `[M]` Reserved warehouse units are never suggested.
- [ ] `[S]` With a shortage, allocations are whole packs, sum to at most the available stock and favour the lowest cover.
- [ ] `[S]` Running the job twice gives one draft per route with the same lines.
- [ ] `[A]` Dead stock in store A with demand in store B produces a store-to-store suggestion.

## Pitfalls

- **Netting only on-hand** → stores reorder every night until the truck arrives → available + in transit + drafts.
- **First-come allocation in a shortage** → the first store in the loop gets everything → proportional whole packs.
- **Suggesting from the warehouse's on-hand** → online orders lose their reserved stock → available minus buffer.
- **Warehouse purchasing on its own sales only** → the warehouse runs dry while stores pull → use transfers out as its demand.

## Related

`domains/inventory/transfers.md` · `domains/inventory/reorder-points.md` · `domains/inventory/demand-forecast-simple.md` · `domains/inventory/reservations.md` · `backend/data/units-of-measure.md` · `domains/inventory/dead-stock-aging.md` · `backend/workflows/scheduled-jobs.md`
