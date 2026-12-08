# Production costing and WIP

- **Situation:** "تكلفة الانتاج", cost of a finished unit, work in progress ("انتاج تحت التشغيل") on the balance sheet, labour and machine hours charged to orders, overhead absorption, standard vs actual cost, variances (usage, price, efficiency, yield), closing an order whose cost differs from plan, "the WIP account doesn't match the open orders".
- **Skip when:** no books are kept for production (the accountant costs products in a spreadsheet), or the output is valued at a fixed price by policy and nobody asks for variances.
- **Decision:** every production order is a cost collector: each issue, return, confirmation, receipt and scrap writes an append-only `ProductionCostEntries` row and posts a balanced journal against `WorkInProgress` in the same transaction; receipts relieve WIP at the order's planned unit cost snapshot, and closing the order settles the remaining WIP balance once, split between output still on hand (a zero-quantity cost adjustment) and a production variance for the rest. Actual cost comes from the movements' recorded costs, never from today's prices. Costing method, account roles and variance breakdown the accountant chooses win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Material cost only, posted per order at completion |
| Standard | WIP account, labour and overhead from confirmations, planned cost roll-up, settlement at close |
| Advanced | Standard costing with variance accounts by type, absorption review at period end, multi-level roll-up runs |

## Rules

### Minimum — always, never cut

- Material cost is the `TotalCostMinor` of the `Consumption` movements (`domains/inventory/inventory-valuation.md`), summed as recorded; never quantity × today's average.
- All amounts are integer minor units (`backend/data/money.md`); time cost = `Seconds × RatePerHourMinor ÷ 3600` half-up per confirmation, never per order total recomputed later.
- Every posting goes through `PostDocument` with a unique `(TenantId, SourceType, SourceId, Purpose)` (`domains/accounting/general-ledger.md`); lines balance (`domains/accounting/journal-entries.md`); a retried document posts once.
- Accounts come from `AccountMappings` roles added for production: `WorkInProgress`, `RawMaterials`, `FinishedGoods`, `AbsorbedLabour`, `AbsorbedOverhead`, `ProductionVariance`, `ScrapLoss`; a missing role → `422 ACCOUNT_MAPPING_MISSING` and the document is not saved.
- Cost figures are visible only with `Inventory.ViewCost`; orders and entries load through the tenant filter, a foreign order → `404`.

### Standard — adds

| Event | Debit | Credit | Amount |
|---|---|---|---|
| Material issue | `WorkInProgress` | `RawMaterials` | movement cost |
| Material return | `RawMaterials` | `WorkInProgress` | cost it left with |
| Confirmation (labour, machine, overhead) | `WorkInProgress` | `AbsorbedLabour` / `AbsorbedOverhead` | minutes × dated rate |
| Production receipt | `FinishedGoods` | `WorkInProgress` | planned unit cost × good units |
| Abnormal scrap (above planned) | `ScrapLoss` | `WorkInProgress` | per `domains/manufacturing/scrap-rework-byproducts.md` |
| Close, residual WIP | `FinishedGoods` (on-hand share) + `ProductionVariance` | `WorkInProgress` | sides swap when negative |

- `ProductionCostEntries(ProductionOrderId, Kind, AmountMinor signed, SourceType, SourceId, EntryDate)` unique on `(TenantId, SourceType, SourceId, Kind)`; the order's WIP = `SUM(AmountMinor)`. The ledger's WIP balance equals the sum over unsettled orders; a month-end check alerts on any difference and never auto-posts.
- Planned unit cost at release = (components' current average × required quantity incl. planned scrap + standard seconds × rates ÷ 3600) ÷ planned quantity, half-up, stored on the order and on the receipt movements.
- Close is a guarded `Completed → Closed` transition; abnormal scrap is posted first in the same transaction (`domains/manufacturing/scrap-rework-byproducts.md`); residual = the WIP balance after it; on-hand share = residual × min(on hand, received) ÷ received, half-up, capped so a credit never takes `ValueMinor` below zero; the rest goes to `ProductionVariance`. One settlement per order (`Purpose = 'Settlement'`).
- WIP of open orders at month end stays on the balance sheet; nothing is "closed" by the period. A document dated in a closed period follows `domains/accounting/period-close.md`.
- Absorbed labour and overhead accounts are compared with actual payroll and overhead expense at period end by the accountant; the under/over-absorption entry is a manual journal, not code.

### Advanced — adds

- Standard costing: receipts at a frozen standard cost per item for the year; variances posted at close by type (material usage, labour efficiency, rate, yield) to their own accounts; inventory never carries variances.
- Cost roll-up job: bottom-up by BOM low-level code, one level per pass, writing `ItemCostEstimates` with the date and the inputs used; marking a new standard is an approved action.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Planned 100 at 50.00, actual WIP 5,320.00, 100 received, 60 still on hand | Residual 320.00: 192.00 to stock value of the output, 128.00 to `ProductionVariance` |
| Actual below plan (residual −150.00), 100 received, 50 on hand now valued at 60.00 in total | On-hand share −75.00 capped at −60.00 to stock; −90.00 credited to variance; `ValueMinor` never negative |
| Order closed with zero good units | Whole WIP to `ProductionVariance` (or `ScrapLoss` per the accountant); no stock adjustment |
| Confirmation of 7 minutes at 95.00/hour | `7 × 60 × 9500 ÷ 3600` = 1,108.33 → 1,108 piastres half-up, posted once |
| Component average changed between issue and close | Issue cost stays as recorded on the movement; close uses entries, not today's average |
| Order closed in May for production in April (April closed) | Settlement dated in May; April's WIP and COGS unchanged |
| Close requested while a material return or labour confirmation is still being posted | Both lock the order row; close waits for the commit, and its WIP sum (a new statement) includes that entry |
| Mapping for `WorkInProgress` missing | `422 ACCOUNT_MAPPING_MISSING`; the issue or close does not happen |
| User without `Inventory.ViewCost`, or another tenant's order id | Cost fields removed / `404` |
| Data at 100× (20,000 open orders, 30 million cost entries) | WIP per order from entries indexed `(TenantId, ProductionOrderId)`; month-end check groups by order once; posting batches summary rows per account |
| Twice / parallel: close pressed twice, or retried after a timeout | Guarded transition lets one through; the other gets `409 INVALID_TRANSITION`; settlement unique key holds even on a replay |

## Example — Standard, Bun + Hono + Drizzle

```ts
const HalfUp = (N: bigint, D: bigint) => (N < 0n ? -((-N * 2n + D) / (2n * D)) : (N * 2n + D) / (2n * D))
const Side = (AccountId: string, Amount: bigint): TLine[] =>
  Amount === 0n ? [] : [{ AccountId, DebitMinor: Amount > 0n ? Amount : 0n, CreditMinor: Amount < 0n ? -Amount : 0n }]

export async function CloseProductionOrder(Ctx: TCtx, OrderId: string, Today: string) {
  return db.transaction(async (Tx) => {
    const [Order] = await Tx.update(ProductionOrders).set({ Status: "Closed" })
      .where(and(eq(ProductionOrders.TenantId, Ctx.TenantId), eq(ProductionOrders.Id, OrderId), inArray(ProductionOrders.BranchId, Ctx.BranchIds), eq(ProductionOrders.Status, "Completed")))
      .returning()
    if (!Order) {
      const [Found] = await Tx.select({ Id: ProductionOrders.Id }).from(ProductionOrders)
        .where(and(eq(ProductionOrders.TenantId, Ctx.TenantId), eq(ProductionOrders.Id, OrderId), inArray(ProductionOrders.BranchId, Ctx.BranchIds)))
      throw Found ? new AppError("INVALID_TRANSITION", 409) : new AppError("ORDER_NOT_FOUND", 404)
    }
    const [Wip] = await Tx.select({ Total: sql<string>`COALESCE(SUM(${ProductionCostEntries.AmountMinor}), 0)` }).from(ProductionCostEntries)
      .where(and(eq(ProductionCostEntries.TenantId, Ctx.TenantId), eq(ProductionCostEntries.ProductionOrderId, OrderId)))
    const Residual = BigInt(Wip.Total)
    if (Residual === 0n) return { Residual }
    const [Level] = await Tx.select({ Quantity: StockLevels.Quantity, ValueMinor: StockLevels.ValueMinor }).from(StockLevels)
      .where(and(eq(StockLevels.TenantId, Ctx.TenantId), eq(StockLevels.BranchId, Order.BranchId), eq(StockLevels.ProductId, Order.OutputVariantId)))
      .for("update")
    const Received = BigInt(Order.CompletedQuantity)
    const OnHand = Level ? BigInt(Math.min(Level.Quantity, Order.CompletedQuantity)) : 0n
    let ToStock = Received > 0n ? HalfUp(Residual * OnHand, Received) : 0n
    if (Level && ToStock < 0n && -ToStock > Level.ValueMinor) ToStock = -Level.ValueMinor
    const ToVariance = Residual - ToStock
    if (ToStock !== 0n) {
      await Tx.insert(StockMovements).values({ TenantId: Ctx.TenantId, BranchId: Order.BranchId, ProductId: Order.OutputVariantId, Delta: 0, Reason: "CostAdjustment", ReferenceType: "ProductionSettlement", ReferenceId: OrderId, TotalCostMinor: ToStock, CreatedBy: Ctx.UserId })
      await Tx.update(StockLevels).set({ ValueMinor: sql`${StockLevels.ValueMinor} + ${ToStock}` })
        .where(and(eq(StockLevels.TenantId, Ctx.TenantId), eq(StockLevels.BranchId, Order.BranchId), eq(StockLevels.ProductId, Order.OutputVariantId)))
    }
    await Tx.insert(ProductionCostEntries).values({ TenantId: Ctx.TenantId, ProductionOrderId: OrderId, Kind: "Settlement", AmountMinor: -Residual, SourceType: "ProductionOrder", SourceId: OrderId, EntryDate: Today })
    const A = await MappedAccounts(Tx, Ctx.TenantId, ["WorkInProgress", "FinishedGoods", "ProductionVariance"])
    await PostDocument(Tx, Ctx.TenantId, { Type: "ProductionOrder", Id: OrderId, Purpose: "Settlement", Date: Today },
      [...Side(A.FinishedGoods, ToStock), ...Side(A.ProductionVariance, ToVariance), ...Side(A.WorkInProgress, -Residual)])
    return { Residual, ToStock, ToVariance }
  })
}
```

Abnormal scrap and by-product credits are posted as cost entries before this step (omitted). The guarded transition locks the order, so receipts and confirmations (which lock the same row) finish first and their entries are in the sum. The output's levels row is locked before the read that decides the split. `HalfUp` rounds away from zero on halves for both signs, and the three lines always balance because `ToVariance` is the remainder. `MappedAccounts` throws `422 ACCOUNT_MAPPING_MISSING`, which rolls back the status change. `Today` is the tenant's local date from `DayBounds`.

Other stacks: ERPs call this "order settlement" or "WIP close"; keep the rule that settlement happens once per order and that past movements are never re-costed.

## Verify

- [ ] `[M]` Material cost on an order equals the sum of its consumption movements' costs after an average-cost change.
- [ ] `[S]` After a month of production, the WIP account equals `SUM(AmountMinor)` over unsettled orders.
- [ ] `[S]` Closing with a negative residual larger than the on-hand value leaves `ValueMinor` at 0 and the rest in variance.
- [ ] `[S]` Closing twice in parallel posts one settlement entry.
- [ ] `[A]` Under standard costing, inventory value per unit equals the standard; all differences sit in variance accounts.

## Pitfalls

- **Receipt valued at "actual so far ÷ units so far"** → the first partial receipt carries setup cost alone, later ones are cheap → planned cost then settle once.
- **WIP as a number on the order row** → drifts from the ledger → append-only entries summed.
- **Settling the whole residual into stock that is mostly sold** → stock value inflated, COGS understated → split by on-hand share.
- **Labour cost from employees' monthly salary divided later** → orders closed before payroll have no labour → dated work-centre rates, absorption reviewed by the accountant.

## Related

`domains/manufacturing/production-orders.md` · `domains/manufacturing/shop-floor-tracking.md` · `domains/manufacturing/scrap-rework-byproducts.md` · `domains/inventory/inventory-valuation.md` · `domains/accounting/general-ledger.md` · `domains/accounting/journal-entries.md` · `domains/accounting/period-close.md` · `domains/accounting/cost-centres.md`
