# Reorder points and purchase suggestions

- **Situation:** "what should we buy this week?", minimum stock alerts ("حد الطلب", "نواقص"), reorder point, safety stock, lead time per supplier, suggested purchase orders, "we ordered the same item twice", forecast with Ramadan or seasonal peaks, items that are always out of stock so their sales look low.
- **Skip when:** a planner orders manually from a stock report and no alert or suggestion is wanted; an ERP or forecasting service owns replenishment.
- **Decision:** a nightly job (after the Cairo day closes) computes, per `(Branch, Variant)`, average daily demand from `Sale` movements over a lookback window counting only days the item was sellable, reorder point = demand × supplier lead time + safety stock, and compares it with available + on order (open PO quantity not yet received) + in transit; items below it get one suggestion row per run grouped by supplier, rounded up to MOQ and pack size, which a buyer turns into a PO. The job never sends a PO by itself at Standard. Parameters the owner or buyer sets win over the computed ones.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Manual min/max per item and branch, low-stock list |
| Standard | Computed reorder points from sales history, lead times, on-order netting, suggestions per supplier |
| Advanced | Seasonal factors (Ramadan, back-to-school), stockout-adjusted demand, auto-drafted POs, thousands of SKUs per branch |

## Rules

### Minimum — always, never cut

- Compare reorder point with available + on order + in transit, never with on-hand alone, or the same item is reordered every night until it arrives.
- Manual `MinQuantity`/`MaxQuantity` per `(TenantId, BranchId, VariantId)` override the computed values when set; inputs are integers 0–10,000,000 with `Min <= Max` → else `400 VALIDATION_FAILED` with `Details` on `MinQuantity`/`MaxQuantity`.
- Every read and write is scoped by `TenantId` and the job carries `TenantId` in its payload; a branch or supplier id of another tenant → `404` (`backend/data/multi-tenancy.md`).
- Suggestions are unique per `(TenantId, BranchId, VariantId, RunDate)`; a rerun of the same day updates its own rows, never adds more.

### Standard — adds

- Demand comes from a daily rollup `DailySales(TenantId, BranchId, VariantId, Day, Quantity, WasSellable)` filled from movements, with `Day` = the sale's date in `Africa/Cairo` (`AT TIME ZONE 'Africa/Cairo'`, DST-aware), never from raw movements at plan time.
- Average daily demand = sales on sellable days ÷ number of sellable days over the lookback (default 56 days); fewer than 14 sellable days → no computed point, the item is flagged "set min/max".
- Reorder point = `ceil(Demand × LeadTimeDays) + SafetyStock`; default safety stock = `ceil(Demand × SafetyDays)` (default 7); lead time from the supplier-item row, else the supplier, else the tenant default.
- Suggested quantity = target (reorder point + demand × review period, or `MaxQuantity`) − (available + on order + in transit), rounded up to `MinOrderQuantity` and to a multiple of the pack size.
- Inactive, discontinued or supplier-less items are excluded and listed separately.
- The job holds an advisory lock per tenant, processes branches in batches, and writes a run row with counts and duration (`backend/workflows/scheduled-jobs.md`).

### Advanced — adds

- Seasonal factors per category and date range (Ramadan dates entered each year by the owner, never computed in code) multiply demand for those days.
- Promotion days are excluded from the baseline or marked, so a flash sale does not inflate the next order.
- Auto-drafted POs per supplier in `Draft` status, still approved by a buyer (`domains/inventory/purchase-orders-receiving.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Item at 5, reorder point 20, a PO of 50 already open | Available + on order = 55 ≥ 20 → no suggestion |
| Item out of stock for 20 of the last 56 days | Average over the 36 sellable days only; the stockout days do not drag demand down |
| New item with 9 days of history | No computed point; flagged "set min/max" |
| Demand 3.4 a day, lead time 5 days, safety 7 days | Reorder point `ceil(17) + ceil(23.8)` = 17 + 24 = 41 |
| Suggested 37, MOQ 50, pack of 12 | Rounded to 60 (≥ 50 and a multiple of 12) |
| Sale at 23:30 Cairo in summer (UTC+3) | Counted on that Cairo day by the zone rules, not on the next UTC day |
| Job runs twice the same night (deploy, retry) | Unique `(TenantId, BranchId, VariantId, RunDate)` upsert: same rows, same numbers |
| Buyer of tenant A opens suggestions with tenant B's branch id | `404`; the job's queries never mix tenants |
| `MinQuantity` 50 with `MaxQuantity` 20, or −5 | `400 VALIDATION_FAILED` with `Details` on the failing field |
| Data at 100× (200,000 variants × 40 branches = 8M pairs) | Set-based SQL over `DailySales` with index `(TenantId, BranchId, Day)` and one `INSERT … SELECT … ON CONFLICT` per branch batch; no per-SKU loop or per-SKU query; finishes inside the night window |
| Twice / parallel: two buyers convert the same suggestion into POs | Conversion is a guarded update `WHERE "Status" = 'Open'`; the second gets `409 SUGGESTION_ALREADY_CONVERTED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ComputeSuggestions(Tx: Tx, TenantId: string, BranchId: string, RunDate: string, LookbackDays: number) {
  if (!Number.isSafeInteger(LookbackDays) || LookbackDays < 14 || LookbackDays > 365) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "LookbackDays", Code: "out_of_range", Params: { Min: 14, Max: 365 } }])
  await Tx.execute(sql`
    INSERT INTO "ReorderSuggestions" ("TenantId", "BranchId", "VariantId", "SupplierId", "RunDate", "ReorderPoint", "SuggestedQuantity", "Status")
    SELECT ${TenantId}, ${BranchId}, D."VariantId", SI."SupplierId", ${RunDate}::date, R."Point",
      CEIL(GREATEST(R."Target" - P."Covered", SI."MinOrderQuantity")::numeric / SI."PackSize") * SI."PackSize", 'Open'
    FROM (
      SELECT "VariantId", SUM("Quantity")::numeric / NULLIF(COUNT(*) FILTER (WHERE "WasSellable"), 0) AS "Demand",
        COUNT(*) FILTER (WHERE "WasSellable") AS "Days"
      FROM "DailySales"
      WHERE "TenantId" = ${TenantId} AND "BranchId" = ${BranchId}
        AND "Day" > ${RunDate}::date - ${LookbackDays}::int AND "Day" <= ${RunDate}::date
      GROUP BY "VariantId") D
    JOIN "SupplierItems" SI ON SI."TenantId" = ${TenantId} AND SI."VariantId" = D."VariantId" AND SI."IsPreferred"
    JOIN "ReorderPosition" P ON P."TenantId" = ${TenantId} AND P."BranchId" = ${BranchId} AND P."VariantId" = D."VariantId"
    CROSS JOIN LATERAL (SELECT
      CEIL(D."Demand" * SI."LeadTimeDays") + CEIL(D."Demand" * 7) AS "Point",
      CEIL(D."Demand" * SI."LeadTimeDays") + CEIL(D."Demand" * 7) + CEIL(D."Demand" * 14) AS "Target") R
    WHERE D."Days" >= 14 AND P."Covered" < R."Point" AND P."IsActive"
    ON CONFLICT ("TenantId", "BranchId", "VariantId", "RunDate")
    DO UPDATE SET "ReorderPoint" = EXCLUDED."ReorderPoint", "SuggestedQuantity" = EXCLUDED."SuggestedQuantity"
    WHERE "ReorderSuggestions"."Status" = 'Open'`)
}
```

`ReorderPosition` is a view of available + open PO quantity + in-transit per `(TenantId, BranchId, VariantId)`, built from `StockLevels`, `PurchaseOrderLines` and transfers, tenant-filtered inside. `DailySales` holds one row per day the item existed, zero-sale days included (otherwise only selling days are counted and demand is overstated); sales on non-sellable days still count in the sum. `SupplierItems` has a partial unique index `(TenantId, VariantId) WHERE "IsPreferred"`, so the join yields one row per variant and the upsert never hits the same row twice. Manual min/max overrides are applied in the same statement with `COALESCE` when present; omitted here for length. Every value goes in as a parameter.

Other stacks: the same set-based statement in any SQL database; pandas or Python only when the forecast model needs it, reading the rollup, not raw movements.

## Verify

- [ ] `[M]` An item with an open PO covering its reorder point gets no suggestion.
- [ ] `[M]` Running the job twice on one night leaves one suggestion per item.
- [ ] `[S]` Stockout days are excluded from the demand average.
- [ ] `[S]` Suggested quantity respects MOQ and pack size.
- [ ] `[A]` A Ramadan factor entered for this year's dates raises demand only inside those dates.

## Pitfalls

- **On-hand only, no on-order netting** → the same item ordered every night → available + on order + in transit.
- **Average over all days including stockouts** → chronic stockouts look like low demand → sellable days only.
- **Per-SKU loop with a query each** → the job runs past morning at scale → one set-based statement per batch.
- **UTC days for sales history** → late-evening sales on the wrong day → Cairo day in the rollup.

## Related

`domains/inventory/purchase-orders-receiving.md` · `domains/inventory/stock-ledger.md` · `backend/workflows/scheduled-jobs.md` · `backend/data/time-zones.md` · `backend/reporting/dashboards-kpis.md`
