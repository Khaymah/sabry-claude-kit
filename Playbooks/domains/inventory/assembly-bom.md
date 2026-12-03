# Assembly and bills of materials

- **Situation:** products made or assembled from components ("تصنيع", "تجميع", "مكونات المنتج"), a bill of materials (BOM), work or production orders, bundles and kits sold as one item ("باكدج", "عرض 3 قطع"), scrap and yield, "we sold a bundle but one of its parts was out of stock", unbuilding a kit.
- **Skip when:** restaurant recipes consumed per dish sold (`domains/restaurants/recipes-stock.md`); full MRP with routings, machine capacity and shop-floor scheduling (a manufacturing ERP).
- **Decision:** a BOM is a versioned list of component quantities in integer base units per one output unit; each product is either a virtual bundle (no stock of its own: available = the minimum over components of floor(component available ÷ quantity), sold by decrementing components) or an assembled item (own stock, made by a production order that consumes components and produces output in one transaction, every movement referencing the order). Production orders snapshot the BOM version at release. Yield, scrap and costing rules the owner or the accountant states win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Bundles of a few stocked items sold together |
| Standard | Assembled products with production orders, BOM versions, cost roll-up, scrap |
| Advanced | Multi-level BOMs, partial completions, substitutes, unbuild, work in progress across days |

## Rules

### Minimum — always, never cut

- `BomLines(TenantId, BomId, ComponentVariantId, QuantityPerUnit)` with `QuantityPerUnit` an integer > 0 in the component's base unit (grams, pieces); never a float (`domains/inventory/stock-ledger.md`).
- Selling a virtual bundle decrements every component by `QuantityPerUnit × Quantity` in one transaction with the same guarded updates, locked in component-id order; any shortfall → `409 OUT_OF_STOCK` naming the component, and nothing is decremented.
- A bundle's displayed availability comes from one SQL aggregate over its components, never a per-component loop in JS.
- BOM, production order and component ids are loaded through the tenant filter; any foreign id → `404`.
- A BOM cannot contain its own product directly or through a sub-assembly; the save checks the graph and rejects with `409 BOM_CYCLE` (`backend/data/hierarchies-trees.md`).

### Standard — adds

- `Boms(Id, TenantId, ProductVariantId, Version, Status)`; one `Active` version per product (partial unique index `WHERE "Status" = 'Active'`); editing creates a new version.
- Production order: `Draft → Released → Completed` (plus `Cancelled`) by guarded updates; with shop-floor receipts and costing, `domains/manufacturing/production-orders.md` adds `InProgress` (after the first partial receipt) and `Closed` (after settlement) on the same table; release copies the BOM lines into `ProductionOrderLines`, so later BOM edits never change an open order.
- Completing `n` units: `Consumption` movements for each component (`QuantityPerUnit × n` plus planned scrap) each with `ReferenceType = 'ProductionOrderLine'` (its own line id, so the unique movement key never collides), and one `Production` movement of `n` for the output with `ReferenceType = 'ProductionOrder'`, in one transaction; any component short → `409 OUT_OF_STOCK`, whole completion rolled back.
- The output's unit cost = consumed components' cost (from valuation, `domains/inventory/inventory-valuation.md`) + configured labour/overhead per unit, divided by good units produced; stored on the production movement.
- Actual output below planned (yield loss) is entered as a number; the variance is recorded, never hidden by inflating component consumption.

### Advanced — adds

- Partial completions: several completion documents per order, each capped by `CompletedQuantity + n <= PlannedQuantity` in a guarded update.
- Multi-level BOMs explode only one level per production order; sub-assemblies are their own orders, so stock of semi-finished goods is real.
- Unbuild: a reverse document returning components at their consumed cost and removing the output at its produced cost.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Bundle of 2 × A and 1 × B; A available 7, B available 5 | Bundle available `min(floor(7/2), 5)` = 3 |
| Bundle sold while B is out of stock | `409 OUT_OF_STOCK` with `ComponentVariantId` of B; A untouched |
| BOM A uses sub-assembly S, and S's BOM adds A | Save rejected with `409 BOM_CYCLE` |
| BOM edited while a production order is `Released` | The order keeps its copied lines; the next order uses the new version |
| Component needs 0.25 kg per unit | Stored as 250 g; quantities and stock in grams |
| Completing 100 units with components for 60 | `409 OUT_OF_STOCK`; at Advanced the planner completes 60 explicitly; never auto-reduced |
| Planned 100, 97 good units produced | Output 97, components consumed for 100 plus planned scrap; yield variance 3 recorded; unit cost spread over 97 |
| Production order id of another tenant, or component of another tenant in a BOM save | `404`; nothing saved |
| `QuantityPerUnit` 0, negative, fractional, or a BOM of 5,000 lines | `400 VALIDATION_FAILED` at the edge with `Details` per line (default cap 500 lines) |
| Data at 100× (catalog page of 500 bundles with 4 components each) | One grouped query: `MIN(GREATEST(COALESCE("Quantity" - "Reserved", 0), 0) / "QuantityPerUnit")` per bundle (integer division floors), `BomLines` `LEFT JOIN` `StockLevels` so a component with no stock row gives 0, indexed `(TenantId, BomId)`, `inArray` over the page's bundle ids (max 100 per page) |
| Twice / parallel: two orders for bundles that share the last units of component A | Guarded decrements in id order: one bundle sale succeeds, the other `409 OUT_OF_STOCK`; no deadlock |
| Twice / parallel: "Complete" pressed twice on one production order | Guarded `Released → Completed`: the second gets `409 ORDER_NOT_RELEASED`, no second consumption |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function CompleteProduction(Ctx: { TenantId: string; UserId: string }, OrderId: string, GoodUnits: number) {
  if (!Number.isSafeInteger(GoodUnits) || GoodUnits < 0 || GoodUnits > 10_000_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "GoodUnits", Code: "out_of_range" }])
  return db.transaction(async (Tx) => {
    const [Order] = await Tx.update(ProductionOrders).set({ Status: "Completed", GoodUnits })
      .where(and(eq(ProductionOrders.TenantId, Ctx.TenantId), eq(ProductionOrders.Id, OrderId), eq(ProductionOrders.Status, "Released")))
      .returning()
    if (!Order) {
      const [Exists] = await Tx.select({ Id: ProductionOrders.Id }).from(ProductionOrders)
        .where(and(eq(ProductionOrders.TenantId, Ctx.TenantId), eq(ProductionOrders.Id, OrderId)))
      throw Exists ? new AppError("ORDER_NOT_RELEASED", 409) : new AppError("ORDER_NOT_FOUND", 404)
    }
    if (GoodUnits > Order.PlannedQuantity) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "GoodUnits", Code: "too_big", Params: { Max: Order.PlannedQuantity } }])
    const Lines = await Tx.select().from(ProductionOrderLines)
      .where(and(eq(ProductionOrderLines.TenantId, Ctx.TenantId), eq(ProductionOrderLines.ProductionOrderId, OrderId)))
      .orderBy(ProductionOrderLines.ComponentVariantId)
    let CostMinor = Order.OverheadPerUnitMinor * BigInt(Order.PlannedQuantity)
    for (const L of Lines) {
      const Qty = L.QuantityPerUnit * Order.PlannedQuantity + L.PlannedScrap
      const Issued = await IssueAtAverage(Tx, { TenantId: Ctx.TenantId, BranchId: Order.BranchId, VariantId: L.ComponentVariantId, Quantity: Qty, Reason: "Consumption", ReferenceType: "ProductionOrderLine", ReferenceId: L.Id, UserId: Ctx.UserId })
      CostMinor += Issued.TotalCostMinor
    }
    if (GoodUnits > 0) {
      await ReceiveAtCost(Tx, { TenantId: Ctx.TenantId, BranchId: Order.BranchId, VariantId: Order.OutputVariantId, Quantity: GoodUnits, TotalCostMinor: CostMinor, Reason: "Production", ReferenceType: "ProductionOrder", ReferenceId: OrderId, UserId: Ctx.UserId })
    }
    return { GoodUnits, CostMinor }
  })
}
```

`IssueAtAverage` and `ReceiveAtCost` are the valuation functions of `inventory-valuation.md` (row lock, cost on the movement); a shortfall throws `409 OUT_OF_STOCK`, which rolls back the status change too. Lines are issued in component-id order, one locked row each; the 500-line BOM cap bounds the round trips. Zero good units writes off the whole consumption as a production loss (posting per the accountant).

Other stacks: same transaction shape; an ERP's work-order API replaces this only if it also owns the stock.

## Verify

- [ ] `[M]` A bundle sale with one component short changes no stock.
- [ ] `[M]` A BOM that includes itself through a sub-assembly is rejected.
- [ ] `[S]` Completing the same production order twice in parallel consumes components once.
- [ ] `[S]` Output unit cost × good units equals consumed cost plus overhead.
- [ ] `[A]` Unbuild returns components at their consumed cost and removes the output at its produced cost.

## Pitfalls

- **Bundles with their own stock column and no link to components** → bundle sells while parts are gone → virtual bundle decrements components.
- **Open production orders reading the live BOM** → consumption changes mid-order → copy lines at release.
- **Fractional quantities as floats** → stock drifts by 0.0001 each sale → integer base units.
- **Yield loss hidden in extra consumption** → wrong component usage reports → record output and variance.

## Related

`domains/inventory/stock-ledger.md` · `domains/inventory/inventory-valuation.md` · `domains/restaurants/recipes-stock.md` · `backend/data/hierarchies-trees.md` · `backend/data/concurrency.md`
