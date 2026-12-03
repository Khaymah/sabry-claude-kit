# Simple demand forecast

- **Situation:** "هنبيع كام الشهر الجاي", expected daily sales per item and branch for ordering, one big order distorting the average, Ramadan and Eid peaks, items that sell twice a month, a new item with no history, a planner who knows better than the number, "is the forecast any good?", whether we need machine learning.
- **Skip when:** turning demand into reorder points and purchase suggestions (`domains/inventory/reorder-points.md` owns that and computes a plain average when no forecast exists); a planning tool or ERP already forecasts and we only read its numbers.
- **Decision:** a nightly job writes one `DemandForecasts` row per `(Branch, Variant, RunDate)` with daily demand in thousandths of a base unit, computed from the `DailySales` rollup over sellable, non-event days as a weighted moving average (last 4 weeks count double over the 4 before) with each day capped at the larger of 3 × the median day and the 95th percentile, so a single bulk order cannot double next month's order; owner-entered event factors (Ramadan, Eid, back-to-school) are applied only to the days they cover, planners override with an expiry date and a reason, and accuracy (WAPE and bias) is measured every week against what actually sold. Window lengths, caps and thresholds are defaults when the project has none; integer storage, sellable-day demand, tenant scope and measured accuracy before any fancier model are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Plain average of sellable days, used by reorder points |
| Standard | Weighted average with outlier cap, event factors, slow-mover window, overrides, weekly accuracy |
| Advanced | Weekday profiles for daily-delivered stores, new items from an analog item, parameter tuning per category from measured accuracy |

## Rules

### Minimum — always, never cut

- Demand is computed from `DailySales` with one row per day the item existed, zero days included, and only days with `WasSellable` (`domains/inventory/reorder-points.md`); averaging over stock-out days makes chronic shortages look like low demand.
- `Day` is the Cairo business date of the sale (`backend/data/time-zones.md`); never UTC dates.
- Stored as `DailyDemandMilli bigint` (1.25 units/day = 1250); never `float`. Consumers round up when they turn it into quantities.
- The job carries `TenantId` in its payload and every statement filters it; a planner reading another tenant's branch → `404`. Override inputs: demand 0–10,000,000,000 milli-units, `ValidTo` within 180 days, reason 5–300 characters → else `400 VALIDATION_FAILED`.

### Standard — adds

- Baseline: the 56 full days before the run date (never the run day itself); days in the last 28 weigh 2, older days 1; each day's quantity capped at `GREATEST(3 × median, p95, 1)` of that item's sellable days in the window. Sales lines from B2B quotes or bulk orders above the owner's bulk threshold are excluded from `DailySales` demand at rollup time and listed separately.
- Fewer than 14 sellable days → no computed row; the item is flagged "new" (Advanced: forecast from an analog item the planner picks).
- Slow movers (fewer than 8 sale days in 56) use a 180-day plain average instead; their reorder logic should be min/max, not a coverage formula.
- `DemandEvents(TenantId, Name, FromDate, ToDate, CategoryId null, FactorBps)` entered by the owner each year (Ramadan and Eid dates move; never computed in code): past event days are excluded from the baseline; for future days inside an event, consumers multiply demand by `FactorBps ÷ 10000`.
- Promotion days are excluded from the baseline like events (`domains/commerce/promotions-pricing-rules.md`), or the next order repeats the promotion's volume.
- `ForecastOverrides(TenantId, BranchId, VariantId, DailyDemandMilli, ValidTo, Reason, CreatedBy)`; consumers use the override while `ValidTo >= today`, else the computed row. Overrides are audited (`backend/data/audit-log.md`).
- Weekly accuracy per category and branch: `WAPE = Σ|actual − forecast| ÷ Σ actual` and `Bias = Σ(forecast − actual) ÷ Σ actual` over the 7 days after each run, stored in `ForecastAccuracy`; a bias beyond ±20% for 4 weeks alerts the planner.
- The job takes an advisory lock per tenant, runs set-based per branch and upserts on `(TenantId, BranchId, VariantId, RunDate)` (`backend/workflows/scheduled-jobs.md`).

### Advanced — adds

- Weekday profile for items selling ≥ 1 a day in daily-delivered stores (bread, dairy): index per weekday = mean of that weekday ÷ mean of all days over 12 weeks, in basis points.
- Change a parameter (window, weights, cap) for a category only when its measured WAPE improves on the last 8 weeks of history; record the change. Reach for statistical or ML models only when that measurement says the simple one is the bottleneck (`ai/fine-tuning-when-not.md` for the same discipline).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Item sells 3/day for 56 days; one day (in the last 28) a customer bought 60 | Day capped at max(3 × 3, p95 = 3) = 9; forecast 3,143 milli-units a day (4,357 without the cap) |
| Out of stock 20 of the last 56 days | Only the 36 sellable days count |
| Item sold on 5 days in 56, 2 units each | Slow mover: 180-day average; flagged for min/max |
| New item with 9 sellable days | No computed row; "new" flag; reorder uses manual min/max |
| Ramadan last year inside the window | Those days excluded from the baseline; this year's Ramadan rows apply the factor only to its dates |
| Planner override 5/day valid to the 30th | Consumers use 5 until the 30th, then the computed value |
| Override with `ValidTo` a year away, or a negative demand | `400 VALIDATION_FAILED` |
| Planner of tenant A asks for tenant B's branch forecast | `404` |
| Sale at 23:30 Cairo during summer time | Counted on that Cairo day in `DailySales` |
| Data at 100× (200,000 SKUs × 40 branches) | One set-based `INSERT … SELECT … ON CONFLICT` per branch over `DailySales` index `(TenantId, BranchId, Day)`; median and p95 via `percentile_cont` grouped per variant; no per-SKU query |
| Twice / parallel: job retried the same night | Advisory lock; upsert on `(TenantId, BranchId, VariantId, RunDate)` writes the same numbers |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ForecastBranch(Tx: Tx, TenantId: string, BranchId: string, RunDate: string) {
  await Tx.execute(sql`
    INSERT INTO "DemandForecasts" ("TenantId", "BranchId", "VariantId", "RunDate", "DailyDemandMilli", "Method", "SellableDays", "SaleDays")
    SELECT ${TenantId}, ${BranchId}, D."VariantId", ${RunDate}::date,
      ROUND(1000 * SUM(LEAST(D."Quantity", C."Cap") * CASE WHEN D."Day" >= ${RunDate}::date - 28 THEN 2 ELSE 1 END)
        / SUM(CASE WHEN D."Day" >= ${RunDate}::date - 28 THEN 2 ELSE 1 END))::bigint,
      'WeightedMA56', COUNT(*), COUNT(*) FILTER (WHERE D."Quantity" > 0)
    FROM "DailySales" D
    JOIN (
      SELECT "VariantId", GREATEST(3 * percentile_cont(0.5) WITHIN GROUP (ORDER BY "Quantity"),
        percentile_cont(0.95) WITHIN GROUP (ORDER BY "Quantity"), 1) AS "Cap"
      FROM "DailySales"
      WHERE "TenantId" = ${TenantId} AND "BranchId" = ${BranchId} AND "WasSellable"
        AND "Day" >= ${RunDate}::date - 56 AND "Day" < ${RunDate}::date
      GROUP BY "VariantId") C ON C."VariantId" = D."VariantId"
    WHERE D."TenantId" = ${TenantId} AND D."BranchId" = ${BranchId} AND D."WasSellable"
      AND D."Day" >= ${RunDate}::date - 56 AND D."Day" < ${RunDate}::date
      AND NOT EXISTS (SELECT 1 FROM "DemandEvents" E WHERE E."TenantId" = ${TenantId} AND E."CategoryId" IS NULL AND D."Day" BETWEEN E."FromDate" AND E."ToDate")
    GROUP BY D."VariantId"
    HAVING COUNT(*) >= 14
    ON CONFLICT ("TenantId", "BranchId", "VariantId", "RunDate")
    DO UPDATE SET "DailyDemandMilli" = EXCLUDED."DailyDemandMilli", "Method" = EXCLUDED."Method", "SellableDays" = EXCLUDED."SellableDays", "SaleDays" = EXCLUDED."SaleDays"`)
}
```

The cap is computed over the same sellable window, so it moves with the item's normal level; event days are left in the cap's sample on purpose and removed from the average. Category-level events join the variant's category the same way (omitted). The window is the 56 full days before `RunDate` (the run day is still selling, so it is never in the sample). The slow-mover pass is a second statement with a 180-day window for rows this one wrote with `SaleDays < 8`. Run on PostgreSQL 16 with untyped parameters: 56 days of 3 with one day of 60 gives 3143 (cap 9), a retry writes the same row.

Other stacks: Python with pandas or statsmodels reads the same rollup when a model needs it; keep the same storage, overrides and accuracy table so consumers do not change.

## Verify

- [ ] `[M]` Stock-out days do not lower demand; zero-sale sellable days do.
- [ ] `[S]` A single bulk day changes the forecast by less than 10%.
- [ ] `[S]` Event days are excluded from the baseline and the factor applies only to future event dates.
- [ ] `[S]` Running the job twice on one night leaves one row per item with the same value.
- [ ] `[S]` WAPE and bias for last week match a hand calculation on a sample category.
- [ ] `[A]` A parameter change is kept only when it lowers measured WAPE on 8 weeks of history.

## Pitfalls

- **Average over all days including stock-outs** → under-ordering spirals → sellable days only.
- **No outlier cap** → one wholesale customer doubles the next order of a retail item → median/p95 cap and bulk exclusion.
- **Ramadan as a fixed date or a code constant** → wrong weeks every year → owner-entered dated rows.
- **A fancier model with no accuracy tracking** → nobody knows if it helps → WAPE and bias first.

## Related

`domains/inventory/reorder-points.md` · `domains/inventory/branch-replenishment.md` · `backend/workflows/scheduled-jobs.md` · `backend/data/time-zones.md` · `domains/commerce/promotions-pricing-rules.md` · `backend/reporting/metric-anomaly-alerts.md`
