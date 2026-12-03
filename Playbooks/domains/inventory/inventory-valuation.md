# Inventory valuation (average cost, FIFO)

- **Situation:** cost of goods sold, stock value, gross profit per order, "تكلفة البضاعة المباعة", "متوسط التكلفة", FIFO vs weighted average, landed costs, a supplier bill that differs from the PO price, "the stock value report doesn't match the books", the value left after the last unit is sold is not zero.
- **Skip when:** stock is not valued in this system (the accountant values it outside), or the ERP owns costing and we only send quantities.
- **Decision:** one costing method per tenant, chosen with the accountant and recorded (default: weighted moving average per `(Tenant, Branch, Variant)`, so each branch or warehouse has its own average; per-company average across branches is the alternative the owner may choose, and then transfers move no value between averages; FIFO when the accountant requires it), never switched silently; cost is fixed on each movement when it happens: inbound movements add their total cost to a `ValueMinor` kept beside the quantity, and outbound movements take `ValueMinor × q ÷ Quantity` (the whole remaining value when they take the last units), both in the same transaction as the stock change, so value never drifts and COGS is read from movements, not recomputed. A costing method, rounding or scope the owner, the accountant or the project already uses wins over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Profit per order needed; one branch; cost from receipts |
| Standard | Several branches, transfers at cost, returns, supplier price corrections, COGS posted to the ledger |
| Advanced | FIFO layers, landed costs, foreign-currency purchases, back-dated documents and revaluation |

## Rules

### Minimum — always, never cut

- `StockLevels` carries `ValueMinor bigint NOT NULL` next to `Quantity`, with `CHECK ("Quantity" > 0 OR "ValueMinor" = 0)` when negative stock is off; money rules from `backend/data/money.md`.
- Never store a rounded average unit cost and multiply it back: the average is derived as `ValueMinor ÷ Quantity` at the moment of issue.
- Issue cost = `(ValueMinor × q + Quantity ÷ 2) ÷ Quantity` (half-up, integer), or exactly `ValueMinor` when `q = Quantity`; written on the movement as `TotalCostMinor` with `UnitCostMinor` for display only.
- Receive, issue and value update happen in one transaction with the `StockLevels` row locked (`SELECT … FOR UPDATE` or one `UPDATE … RETURNING`), so two sales never compute cost from the same old value (`backend/data/concurrency.md`).
- Every valuation query and update filters `TenantId` and the user's allowed branches; cost fields are hidden from roles without `Inventory.ViewCost` (`backend/reporting/report-permissions.md`).

### Standard — adds

- Receipts add the GRN line's cost (`domains/inventory/purchase-orders-receiving.md`); transfers move value at the source's issue cost, never at a sales price, so a transfer creates no profit (`domains/inventory/transfers.md`).
- Customer returns re-enter at the cost recorded on the original sale movement, not today's average (`domains/commerce/returns.md`).
- Supplier returns leave at the cost of the receipt they return when FIFO; under average, at the current average, with the difference to the receipt cost posted as a price variance.
- A supplier bill priced differently from the receipt: the difference times the units still on hand goes into `ValueMinor`; the part for units already sold goes to a COGS variance account; both by a `CostAdjustment` movement with zero quantity.
- COGS and inventory journal entries are generated from movements, once per movement, by the ledger's unique `(TenantId, SourceType, SourceId, Purpose)` key with `Purpose = 'CostOfSales'` (`domains/accounting/general-ledger.md`), using the movement's `TotalCostMinor` as is, so COGS in the books equals the sum of issue costs.
- A month-end check compares the inventory account balance in the ledger with `SUM("ValueMinor")` per branch and alerts on any difference; it never auto-posts a fix.
- Back-dated documents are dated today when their date falls in a closed period (`domains/accounting/period-close.md`); valuation is never recomputed retroactively across a closed period.

### Advanced — adds

- FIFO: `CostLayers(TenantId, BranchId, VariantId, ReceivedAt, RemainingQuantity, RemainingValueMinor)`; issues consume oldest layers first with the levels row locked; a layer's last unit takes its remaining value.
- Landed costs allocated to receipt lines by value or weight, added to `ValueMinor` (and to FIFO layers) for the units still on hand.
- Negative stock, if the owner allows it, issues at the last known average; the next receipt posts the difference as a variance instead of distorting the new average.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Receive 3 units for 100.00 EGP total, sell 1, 1, 1 | Issues of 3333, 3334 and 3333 piasters (half-up of value ÷ quantity, last one takes the rest); value 0 after the last unit |
| Receive 10 at 50.00, then 10 at 70.00 | Value 120000 for 20 units; issue of 5 costs 30000 |
| Free sample received at zero cost | Allowed and flagged; it lowers the average; never treated as missing cost |
| Return of an item sold last month at cost 4200 | Re-enters at 4200, whatever today's average is |
| Supplier bill 10% above the receipt after half the goods are sold | Half the difference to `ValueMinor`, half to COGS variance, one `CostAdjustment` movement |
| Back-dated receipt into a closed month | Dated in the open period; no recalculation of closed-period COGS |
| User without `Inventory.ViewCost`, or a branch outside their list, requests the stock value report | Cost columns removed / `404` for the foreign branch; no totals that reveal hidden values |
| Value of 2,000,000 units × 50,000.00 EGP | `bigint` piasters (10^13) is safe; JS `Number` on these values is a bug |
| Data at 100× (50M movements, stock value report for 200,000 SKUs) | Report reads `StockLevels.ValueMinor` grouped by branch; FIFO layers on partial index `(TenantId, VariantId, BranchId, ReceivedAt) WHERE "RemainingQuantity" > 0`; never replays history per request |
| Twice / parallel: two cashiers sell the last 2 of 3 units at the same time | The levels row lock orders them: first takes `Value × 1 ÷ 3`, second sees the new value and quantity; totals still sum to the original value |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function IssueAtAverage(Tx: Tx, M: { TenantId: string; BranchId: string; VariantId: string; Quantity: number; FromReserved?: number; Reason: string; ReferenceType: string; ReferenceId: string; UserId: string }) {
  const Held = M.FromReserved ?? 0
  if (!Number.isSafeInteger(M.Quantity) || M.Quantity <= 0 || M.Quantity > 1_000_000_000 || !Number.isSafeInteger(Held) || Held < 0 || Held > M.Quantity) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Quantity", Code: "out_of_range" }])
  const [Level] = await Tx.select({ Quantity: StockLevels.Quantity, Reserved: StockLevels.Reserved, ValueMinor: StockLevels.ValueMinor })
    .from(StockLevels)
    .where(and(eq(StockLevels.TenantId, M.TenantId), eq(StockLevels.BranchId, M.BranchId), eq(StockLevels.ProductId, M.VariantId)))
    .for("update")
  if (!Level || Level.Reserved < Held || Level.Quantity - Level.Reserved + Held < M.Quantity) throw new AppError("OUT_OF_STOCK", 409, { VariantId: M.VariantId })
  const Qty = BigInt(Level.Quantity)
  const Q = BigInt(M.Quantity)
  const Cost = Q === Qty ? Level.ValueMinor : (Level.ValueMinor * Q + Qty / 2n) / Qty
  const Inserted = await Tx.insert(StockMovements).values({
    TenantId: M.TenantId, BranchId: M.BranchId, ProductId: M.VariantId, Delta: -M.Quantity, Reason: M.Reason,
    ReferenceType: M.ReferenceType, ReferenceId: M.ReferenceId, TotalCostMinor: -Cost, CreatedBy: M.UserId,
  }).onConflictDoNothing().returning({ Id: StockMovements.Id })
  if (Inserted.length === 0) throw new AppError("MOVEMENT_CONFLICT", 409)
  await Tx.update(StockLevels)
    .set({ Quantity: sql`${StockLevels.Quantity} - ${M.Quantity}`, Reserved: sql`${StockLevels.Reserved} - ${Held}`, ValueMinor: sql`${StockLevels.ValueMinor} - ${Cost}` })
    .where(and(eq(StockLevels.TenantId, M.TenantId), eq(StockLevels.BranchId, M.BranchId), eq(StockLevels.ProductId, M.VariantId)))
  return { TotalCostMinor: Cost }
}

export async function ReceiveAtCost(Tx: Tx, M: { TenantId: string; BranchId: string; VariantId: string; Quantity: number; TotalCostMinor: bigint; Reason: string; ReferenceType: string; ReferenceId: string; UserId: string }) {
  if (!Number.isSafeInteger(M.Quantity) || M.Quantity <= 0 || M.Quantity > 1_000_000_000 || M.TotalCostMinor < 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Quantity", Code: "out_of_range" }])
  const Inserted = await Tx.insert(StockMovements).values({
    TenantId: M.TenantId, BranchId: M.BranchId, ProductId: M.VariantId, Delta: M.Quantity, Reason: M.Reason,
    ReferenceType: M.ReferenceType, ReferenceId: M.ReferenceId, TotalCostMinor: M.TotalCostMinor, CreatedBy: M.UserId,
  }).onConflictDoNothing().returning({ Id: StockMovements.Id })
  if (Inserted.length === 0) throw new AppError("MOVEMENT_CONFLICT", 409)
  await Tx.execute(sql`
    INSERT INTO "StockLevels" ("TenantId", "BranchId", "ProductId", "Quantity", "ValueMinor")
    VALUES (${M.TenantId}, ${M.BranchId}, ${M.VariantId}, ${M.Quantity}, ${M.TotalCostMinor})
    ON CONFLICT ("TenantId", "BranchId", "ProductId") DO UPDATE
      SET "Quantity" = "StockLevels"."Quantity" + EXCLUDED."Quantity", "ValueMinor" = "StockLevels"."ValueMinor" + EXCLUDED."ValueMinor"`)
}
```

`ValueMinor` is `bigint` in `mode: "bigint"`; the row lock comes before the read that decides the cost. A sale that converts its own reservation passes `FromReserved`, so its held units count as available to it and `Reserved` falls in the same `UPDATE` as `Quantity`, which keeps the `Reserved <= Quantity` check true (`domains/inventory/reservations.md`); without it a reserved order could never be issued. The caller converts the holds first (marks its `Reservations` rows `Converted` under the `Status = 'Active'` guard, as `domains/inventory/supplier-returns.md` dispatch does) and only then calls `IssueAtAverage` with the converted quantity as `FromReserved`, so a hold the expiry job already released is never subtracted from `Reserved` twice. `OUT_OF_STOCK` carries the `VariantId`, so a production or multi-line caller can show which item is short. The movement is inserted before the level changes, so the unique movement index from `stock-ledger.md` stops a retried document from moving stock or value twice; the caller's idempotency layer turns that `409 MOVEMENT_CONFLICT` into the first result.

Other stacks: the same two-column (quantity, value) approach works in any SQL database; avoid ERP-style stored unit cost with four decimals unless the accountant requires it.

## Verify

- [ ] `[M]` Receive 3 for 100.00, sell all three one by one: issue costs sum to exactly 10000 piasters, value 0.
- [ ] `[M]` 20 parallel single-unit sales: sum of issue costs equals the starting value minus the ending value.
- [ ] `[S]` A transfer moves value at cost; company-wide value is unchanged by it.
- [ ] `[S]` A customer return re-enters at the original sale's cost.
- [ ] `[S]` After a month of mixed movements, the ledger's inventory account equals `SUM("ValueMinor")` and COGS equals the sum of issue costs.
- [ ] `[A]` FIFO: a sale spanning two layers takes the old layer's remainder plus part of the new one.

## Pitfalls

- **Stored average unit cost × quantity** → value drifts and the last unit leaves a residue → quantity plus total value.
- **Cost computed at report time from today's average** → past profit changes daily → cost fixed on the movement.
- **Read level, compute cost, update without a lock** → two sales use the same value → lock first.
- **Switching from average to FIFO mid-year in code** → books no longer reconcile → an accountant-approved cut-over with an opening layer per item.

## Related

`domains/inventory/stock-ledger.md` · `domains/inventory/purchase-orders-receiving.md` · `domains/accounting/general-ledger.md` · `domains/accounting/period-close.md` · `backend/data/money.md` · `backend/reporting/report-permissions.md`
