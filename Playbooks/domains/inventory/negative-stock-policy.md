# Negative stock policy

- **Situation:** "الكاشير مش عارف يبيع والبضاعة قدامه", selling before the receipt is entered, stock showing −4, whether to allow negative stock, cost of goods sold for units sold below zero, the average cost jumping after a receipt clears a negative, negative items nobody fixes, turning negative selling off again.
- **Skip when:** restaurant ingredient consumption, which always sells first (`domains/restaurants/recipes-stock.md` owns that rule); the project keeps the default guard and never allows negative stock (`domains/inventory/stock-ledger.md` is enough).
- **Decision:** negative stock is off by default; the owner may enable it per branch, for sales only, down to a floor (`MaxNegativeUnits`), never for serialised, batch-tracked or consigned variants and never for transfers, write-offs or supplier returns; units sold below zero are issued at the variant's last receipt unit cost, and the receipt that brings the row back up revalues those units at its own cost, posting the difference to cost of sales in the same transaction so the average after the receipt equals the receipt cost. Floors, codes and the report schedule are defaults when the project has none; the per-branch owner decision, movements for every change and value that returns to exactly 0 at quantity 0 are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Off everywhere; the till shows a clear "out of stock in the system" message and a manager path to receive first |
| Standard | Enabled per branch with a floor, last-cost issue, catch-up revaluation on receipt, daily negative report |
| Advanced | Per-category floors, automatic count task for rows negative longer than N days, negative-stock KPIs per branch |

## Rules

### Minimum — always, never cut

- Default off. Enabling is a `SystemSettings` change per `(TenantId, BranchId)` by the owner role, audited (`backend/data/system-settings-table.md`, `backend/data/audit-log.md`); the request body never turns it on.
- Only the sale path (and the owner's named consumption reasons) may cross zero. Transfers, write-offs, supplier returns, adjustments and reservations keep the `Quantity − Reserved ≥ q` guard; a reservation on a row at or below zero is `409 OUT_OF_STOCK`.
- Serialised, batch-tracked and consigned variants never go negative: a unit or batch that does not exist in the system cannot be sold (`domains/inventory/serial-numbers-warranty.md`, `domains/inventory/batches-expiry.md`, `domains/inventory/consignment-stock.md`).
- The floor is in SQL: `WHERE "Quantity" - "Reserved" - $q >= -$MaxNegativeUnits`; past it → `409 OUT_OF_STOCK`. The constraint becomes `CHECK ("Quantity" >= 0 OR "AllowNegative")` as `stock-ledger.md` says, plus `CHECK (("Quantity" > 0) OR ("Quantity" = 0 AND "ValueMinor" = 0) OR ("Quantity" < 0 AND "ValueMinor" <= 0))`.
- Turning the policy off while rows of that branch are negative → `409 NEGATIVE_STOCK_EXISTS` with the list; they are cleared by receipts or a count first.

### Standard — adds

- `StockLevels.LastUnitCostMinor` is set by every receipt (`TotalCostMinor ÷ Quantity`, half-up). Units issued beyond the available quantity cost `LastUnitCostMinor` each; a variant with no receipt ever cannot go negative (`409 OUT_OF_STOCK`).
- Receipt into a negative row: `Covered = min(q, −Quantity)`; the covered units' true cost is their share of the receipt; their provisional cost is their share of the negative value; the difference is written as a zero-quantity `CostAdjustment` movement and posted to `CostOfSales` against `Inventory` through `PostDocument` (`Purpose = 'NegativeCatchUp'`, `domains/accounting/general-ledger.md`) in the receipt's transaction (`domains/inventory/inventory-valuation.md` Advanced).
- A daily report lists every negative row with its age, last sale and branch; rows negative more than 7 days (owner setting) create a count task (`domains/inventory/stock-counts.md`).
- Profit reports mark sales that went below zero as "provisional cost" until the catch-up receipt posts.

### Advanced — adds

- Floors per category (fresh bread −50, phones 0).
- Catch-up revaluations crossing a closed period post in the first open period (`domains/accounting/period-close.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| On hand 2, floor 10, sale of 5 | Sale succeeds; quantity −3; 2 units at average, 3 at `LastUnitCostMinor` |
| On hand −8, floor 10, sale of 3 | `409 OUT_OF_STOCK`; −11 would pass the floor |
| At −4 (value −20,000, last cost 50.00), receive 10 for 600.00 | Covered 4 cost 24,000 vs provisional 20,000: `CostAdjustment` −4,000 and cost of sales +4,000; level 6 units, value 36,000 (= 60.00 each) |
| At −4 (value −20,000), receive 3 for 180.00 | Covered 3: true 18,000, provisional 15,000, variance 3,000; level −1, value −5,000 |
| Receipt cost lower than the provisional cost | Negative variance: cost of sales credited; never a positive value at a negative quantity |
| Branch transfer from a negative row | `409 OUT_OF_STOCK`; transfers keep the guard |
| Owner disables the policy while 12 rows are negative | `409 NEGATIVE_STOCK_EXISTS` listing the 12 |
| Cashier sends `AllowNegative: true` in the sale body | Ignored; the setting is read on the server per branch |
| Sale on a serialised phone with no unit in stock | `409 OUT_OF_STOCK` whatever the branch setting |
| Data at 100× (40 branches, 3% of 200,000 SKUs negative) | Daily report reads partial index `StockLevels (TenantId, BranchId) WHERE "Quantity" < 0`; no full scan |
| Twice / parallel: two tills sell the last units down to the floor | Both run the floor-guarded `UPDATE`; the one that would pass the floor gets `409 OUT_OF_STOCK` |
| Twice / parallel: a sale and the catch-up receipt hit the same row | Both lock the levels row; whichever is second computes from the first's result; value still returns to the receipt cost |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ReceiveIntoNegative(Tx: Tx, M: { TenantId: string; BranchId: string; VariantId: string; Quantity: number; TotalCostMinor: bigint; ReferenceId: string; UserId: string; Date: string }) {
  const [L] = await Tx.select({ Quantity: StockLevels.Quantity, ValueMinor: StockLevels.ValueMinor }).from(StockLevels)
    .where(and(eq(StockLevels.TenantId, M.TenantId), eq(StockLevels.BranchId, M.BranchId), eq(StockLevels.ProductId, M.VariantId))).for("update")
  const Receive = () => ReceiveAtCost(Tx, { TenantId: M.TenantId, BranchId: M.BranchId, VariantId: M.VariantId, Quantity: M.Quantity, TotalCostMinor: M.TotalCostMinor,
    Reason: "Receive", ReferenceType: "GoodsReceiptLine", ReferenceId: M.ReferenceId, UserId: M.UserId })
  if (!L || L.Quantity >= 0) { await Receive(); return { VarianceMinor: "0" } }
  const Short = BigInt(-L.Quantity)
  const Q = BigInt(M.Quantity)
  const Covered = Q < Short ? Q : Short
  const TrueCost = Covered === Q ? M.TotalCostMinor : (M.TotalCostMinor * Covered + Q / 2n) / Q
  const Provisional = Covered === Short ? -L.ValueMinor : (-L.ValueMinor * Covered + Short / 2n) / Short
  const Variance = TrueCost - Provisional
  if (Variance !== 0n) {
    await Tx.insert(StockMovements).values({ TenantId: M.TenantId, BranchId: M.BranchId, ProductId: M.VariantId, Delta: 0, Reason: "CostAdjustment",
      ReferenceType: "NegativeCatchUp", ReferenceId: M.ReferenceId, TotalCostMinor: -Variance, CreatedBy: M.UserId })
    await Tx.update(StockLevels).set({ ValueMinor: sql`${StockLevels.ValueMinor} - ${Variance}` })
      .where(and(eq(StockLevels.TenantId, M.TenantId), eq(StockLevels.BranchId, M.BranchId), eq(StockLevels.ProductId, M.VariantId)))
    const A = await MappedAccounts(Tx, M.TenantId, ["CostOfSales", "Inventory"])
    const Abs = Variance < 0n ? -Variance : Variance
    await PostDocument(Tx, M.TenantId, { Type: "GoodsReceiptLine", Id: M.ReferenceId, Purpose: "NegativeCatchUp", Date: M.Date }, [
      { AccountId: Variance > 0n ? A.CostOfSales : A.Inventory, DebitMinor: Abs, CreditMinor: 0n },
      { AccountId: Variance > 0n ? A.Inventory : A.CostOfSales, DebitMinor: 0n, CreditMinor: Abs },
    ])
  }
  await Receive()
  return { VarianceMinor: String(Variance) }
}
```

The row is locked before the read that decides the variance. The variance is applied before the receipt: the row stays at a negative quantity with a value ≤ 0 throughout, so the value `CHECK` (checked per statement, not deferrable) holds even when the receipt lands exactly on 0. `ValueMinor` is negative on a negative row, so `-L.ValueMinor` is the provisional cost of all short units; shares are half-up on non-negative integers. The receipt also updates `LastUnitCostMinor` (omitted). The zero-quantity `CostAdjustment` row is a direct insert because `MoveStock` rejects `Delta = 0`. The −4 / receive 10 and the exactly-to-zero sequences were run on PostgreSQL 16 against both `CHECK`s.

Other stacks: Odoo and ERPNext both allow "negative stock" as a setting and revalue on the next receipt in a similar way; check which cost they use for the below-zero issue and keep one rule.

## Verify

- [ ] `[M]` With the policy off, no path can take any row below zero, under 20 parallel sales.
- [ ] `[M]` A transfer, write-off or reservation never crosses zero even with the policy on.
- [ ] `[S]` After a receipt clears a negative, value ÷ quantity equals the receipt's unit cost and the variance is in cost of sales.
- [ ] `[S]` Quantity 0 always has value 0 (the `CHECK` holds after mixed sales and receipts).
- [ ] `[A]` A row negative for 8 days has a count task.

## Pitfalls

- **Dropping the guard everywhere** → transfers send stock that does not exist → sales path only.
- **Negative units issued at 0 cost** → huge margins until the receipt, then a cost spike → last receipt cost and catch-up.
- **Receipt simply added to a negative value** → the new average is wrong for months → revalue the covered units.
- **No report of negative rows** → they stay negative forever → daily list and count tasks.

## Related

`domains/inventory/stock-ledger.md` · `domains/inventory/inventory-valuation.md` · `domains/restaurants/recipes-stock.md` · `domains/accounting/general-ledger.md` · `domains/inventory/stock-counts.md` · `backend/data/system-settings-table.md` · `backend/data/concurrency.md`
