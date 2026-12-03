# Production orders

- **Situation:** work orders in a factory ("امر تشغيل", "امر انتاج"), releasing an order to the floor, issuing raw materials ("صرف خامات"), backflush vs manual issue, partial completions ("استلمنا 400 من 1000"), over- or under-production, cancelling an order after material went out, "the order is finished but still has cost on it". Simple assembly of kits with one-step completion: `domains/inventory/assembly-bom.md`.
- **Skip when:** the business only assembles bundles at sale time, or an external MES/ERP owns the order and posts stock to us (then store its order id on our movements and nothing more).
- **Decision:** a production order snapshots the `Active` BOM and routing at release into its own `ProductionOrderLines` and `ProductionOrderOperations`; it moves stock only through append-only movements that reference its own issue, return and receipt documents (manual issue for lot-tracked, costly or controlled components, backflush at each receipt for cheap bulk ones); it takes any number of partial receipts, each capped by a guarded relative update of `CompletedQuantity`; and it ends twice: `Completed` (no more production) then `Closed` (costs settled, WIP zero). Status names, tolerance and codes the owner or project already uses win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One-step make-to-stock orders, manual issue, one receipt per order |
| Standard | Partial receipts, backflush, BOM/routing snapshot, material returns, WIP costing |
| Advanced | Multi-level orders linked by pegging, lot-tracked output, reversals of receipts, several plants |

## Rules

### Minimum — always, never cut

- Statuses `Draft → Released → InProgress → Completed → Closed`, plus `Cancelled`; every transition is a guarded `UPDATE … WHERE "Status" IN (…)` with the tenant filter (`backend/workflows/state-machines.md`); a lost race → `409 INVALID_TRANSITION`.
- Release copies the `Active` BOM version into `ProductionOrderLines(ComponentVariantId, QuantityPerUnit, PlannedScrap, IssueMethod, IssuedQuantity, ReturnedQuantity)`, with `PlannedScrap = ceil(QuantityPerUnit × Planned × ScrapBps ÷ 10,000)` from the BOM line's scrap rate; a BOM that is not `Active` → `409 BOM_NOT_ACTIVE`. Later BOM edits never touch a released order.
- Stock moves only through `IssueAtAverage` / `ReceiveAtCost` (`domains/inventory/inventory-valuation.md`) with `Reason` `Consumption` (issue), `MaterialReturn` (back to store) or `Production` (receipt); `ReferenceType` names the document line that caused it, so two partial issues of one component are two movements under the unique key of `domains/inventory/stock-ledger.md`.
- Quantities are integers in base units (`backend/data/units-of-measure.md`); good and scrap quantities 0–10,000,000 each, not both 0 → else `400 VALIDATION_FAILED`.
- Order, line, component and branch ids load through the tenant filter and the user's allowed branches; a foreign id → `404`.
- A component short at issue or backflush → `409 OUT_OF_STOCK`; the whole document rolls back, never a silent partial issue.

### Standard — adds

- Each receipt is a `ProductionReceipts` row unique on `(TenantId, IdempotencyKey)`; it first raises `CompletedQuantity` by a guarded update `WHERE "CompletedQuantity" + $good <= "PlannedQuantity" + "OverTolerance"` → no row is `409 OVER_COMPLETION`. Default tolerance 0; the owner sets it per product.
- Backflush is cumulative: after each receipt, a backflush line's target is `ceil((QuantityPerUnit × Planned + PlannedScrap) × (Completed + Scrapped) ÷ Planned)` and the movement is target minus `IssuedQuantity`, so rounding never drifts over ten receipts.
- Lot-tracked or serialised components are never backflushed blind: they are issued manually by lot (`domains/inventory/batches-expiry.md`), or the backflush records the FEFO lots it took on issue lines.
- Manual issue is not checked against completion by default (a usage variance shows at close); a tenant flag `RequireIssueBeforeReceipt` blocks a receipt whose manual lines are below the pro-rata requirement with `409 MATERIAL_NOT_ISSUED`.
- Unused material goes back by a material return capped at `IssuedQuantity − ReturnedQuantity` per line (guarded update), at the cost it left with.
- Cancel is allowed only with nothing issued and nothing received; otherwise return material first → `409 ORDER_HAS_ISSUES`.
- `Completed` blocks new receipts and issues but allows returns and cost postings; `Closed` runs the settlement of `domains/manufacturing/production-costing.md` and then rejects every change with `409 ORDER_CLOSED`.
- Receipts are valued at the order's `PlannedUnitCostMinor` snapshot; the difference to actual cost is settled at close, never by changing past movements.

### Advanced — adds

- A wrong receipt is reversed by a reversal document (`Reason = 'Reversal'`) that lowers `CompletedQuantity` by the same guarded pattern; if the output was already shipped or consumed, it fails with `409 OUT_OF_STOCK`.
- Sub-assembly orders are their own orders pegged to the parent (`domains/manufacturing/material-requirements-planning.md`); the parent issues the sub-assembly like any component.
- Order numbers from `DocumentCounters` / `NextNumber` at release, taken last in the transaction (`backend/data/ids-and-numbers.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| BOM changed from 4 to 5 screws after the order was released | Order keeps 4 per unit; the next release uses 5 |
| Release of an order whose BOM is `Draft` or `Obsolete` | `409 BOM_NOT_ACTIVE`; order stays `Draft` |
| Receipt of 400 on an order of 1,000 | `CompletedQuantity` 400, status `InProgress`, backflush for 400 units; output stock +400 at planned cost |
| Receipt of 1,030 total with `OverTolerance` 20 | The receipt that crosses 1,020 gets `409 OVER_COMPLETION`; nothing moves |
| Backflush component short at a receipt | `409 OUT_OF_STOCK`; the transaction rolls back: no receipt, no output, no other consumption |
| 3 receipts of 333, 333, 334 with a component of 1 g per unit plus 10 g planned scrap | Backflushed 337, 336, 337 g; total 1,010 g exactly |
| Cancel an order after 200 kg of flour were issued | `409 ORDER_HAS_ISSUES` until a material return brings the net issue to 0 |
| Material return of more than was issued for that line | `409 RETURN_EXCEEDS_ISSUED`; guarded update matched no row |
| Production order id of another tenant, or a branch outside the user's list | `404`; nothing read or written |
| Data at 100× (5,000 open orders, BOMs of 300 lines, 50 receipts/min) | Backflush selects only that order's `Backflush` lines on `(TenantId, ProductionOrderId)`, components issued in id order; order list keyset-paginated on `(TenantId, Status, DueDate, Id)`, max 100 per page |
| Twice / parallel: tablet retries a receipt with the same `Idempotency-Key` | Receipt insert hits the unique key; the existing receipt id is returned, no second movement; the same key with another order or quantity → `422 IDEMPOTENCY_KEY_REUSED` |
| Twice / parallel: two receipts of 600 on an order of 1,000 | Order row locked by the first guarded update; the second re-checks and gets `409 OVER_COMPLETION` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RecordReceipt(Ctx: TCtx, OrderId: string, In: { Good: number; Scrap: number; IdempotencyKey: string }) {
  const Bad = (["Good", "Scrap"] as const).filter((F) => !Number.isSafeInteger(In[F]) || In[F] < 0 || In[F] > 10_000_000)
  if (Bad.length || In.Good + In.Scrap === 0) throw new AppError("VALIDATION_FAILED", 400, Bad.map((Field) => ({ Field, Code: "out_of_range" })))
  return db.transaction(async (Tx) => {
    const [Receipt] = await Tx.insert(ProductionReceipts).values({ TenantId: Ctx.TenantId, ProductionOrderId: OrderId, GoodQuantity: In.Good, ScrapQuantity: In.Scrap, IdempotencyKey: In.IdempotencyKey, CreatedBy: Ctx.UserId })
      .onConflictDoNothing().returning({ Id: ProductionReceipts.Id })
    if (!Receipt) {
      const [Prior] = await Tx.select().from(ProductionReceipts).where(and(eq(ProductionReceipts.TenantId, Ctx.TenantId), eq(ProductionReceipts.IdempotencyKey, In.IdempotencyKey)))
      if (Prior.ProductionOrderId !== OrderId || Prior.GoodQuantity !== In.Good || Prior.ScrapQuantity !== In.Scrap) throw new AppError("IDEMPOTENCY_KEY_REUSED", 422)
      return { Replayed: true, ReceiptId: Prior.Id }
    }
    const [Order] = await Tx.update(ProductionOrders).set({
      CompletedQuantity: sql`${ProductionOrders.CompletedQuantity} + ${In.Good}`,
      ScrappedQuantity: sql`${ProductionOrders.ScrappedQuantity} + ${In.Scrap}`, Status: "InProgress",
    }).where(and(eq(ProductionOrders.TenantId, Ctx.TenantId), eq(ProductionOrders.Id, OrderId), inArray(ProductionOrders.BranchId, Ctx.BranchIds),
      inArray(ProductionOrders.Status, ["Released", "InProgress"]),
      sql`${ProductionOrders.CompletedQuantity} + ${In.Good} <= ${ProductionOrders.PlannedQuantity} + ${ProductionOrders.OverTolerance}`)).returning()
    if (!Order) {
      const [Found] = await Tx.select({ Status: ProductionOrders.Status }).from(ProductionOrders)
        .where(and(eq(ProductionOrders.TenantId, Ctx.TenantId), eq(ProductionOrders.Id, OrderId), inArray(ProductionOrders.BranchId, Ctx.BranchIds)))
      if (!Found) throw new AppError("ORDER_NOT_FOUND", 404)
      throw new AppError(Found.Status === "Closed" ? "ORDER_CLOSED" : ["Released", "InProgress"].includes(Found.Status) ? "OVER_COMPLETION" : "ORDER_NOT_RELEASED", 409)
    }
    const Units = BigInt(Order.CompletedQuantity + Order.ScrappedQuantity)
    const Planned = BigInt(Order.PlannedQuantity)
    const Lines = await Tx.select().from(ProductionOrderLines)
      .where(and(eq(ProductionOrderLines.TenantId, Ctx.TenantId), eq(ProductionOrderLines.ProductionOrderId, OrderId), eq(ProductionOrderLines.IssueMethod, "Backflush")))
      .orderBy(ProductionOrderLines.ComponentVariantId)
    for (const L of Lines) {
      const Required = BigInt(L.QuantityPerUnit) * Planned + BigInt(L.PlannedScrap)
      const Target = (Required * Units + Planned - 1n) / Planned
      const Qty = Number(Target) - L.IssuedQuantity
      if (Qty <= 0) continue
      await IssueAtAverage(Tx, { TenantId: Ctx.TenantId, BranchId: Order.BranchId, VariantId: L.ComponentVariantId, Quantity: Qty, Reason: "Consumption", ReferenceType: "ProductionReceipt", ReferenceId: Receipt.Id, UserId: Ctx.UserId })
      await Tx.update(ProductionOrderLines).set({ IssuedQuantity: sql`${ProductionOrderLines.IssuedQuantity} + ${Qty}` })
        .where(and(eq(ProductionOrderLines.TenantId, Ctx.TenantId), eq(ProductionOrderLines.Id, L.Id)))
    }
    if (In.Good > 0) await ReceiveAtCost(Tx, { TenantId: Ctx.TenantId, BranchId: Order.BranchId, VariantId: Order.OutputVariantId, Quantity: In.Good, TotalCostMinor: Order.PlannedUnitCostMinor * BigInt(In.Good), Reason: "Production", ReferenceType: "ProductionReceipt", ReferenceId: Receipt.Id, UserId: Ctx.UserId })
    return { Replayed: false, ReceiptId: Receipt.Id, CompletedQuantity: Order.CompletedQuantity }
  })
}
```

The guarded update locks the order row, so a parallel receipt waits and then reads the lines after the first one's backflush; the cumulative target stays exact. A replayed key returns before touching the order. The backflush movement key is `(ProductionReceipt, ReceiptId, Component)`, unique per receipt; lot-tracked lines are `Manual` and never reach this loop. The cost entries and journals of the receipt and the backflush are written in the same transaction by the posting functions of `domains/manufacturing/production-costing.md` (omitted here).

Other stacks: the same document-per-action shape in any ERP; never a single "update order quantity" endpoint that moves stock implicitly.

## Verify

- [ ] `[M]` Editing the BOM after release changes no line of the open order.
- [ ] `[M]` A receipt with one backflush component short leaves stock, order and receipts unchanged.
- [ ] `[S]` 20 parallel receipts of 100 on an order of 1,000: exactly 10 succeed, `CompletedQuantity` 1,000.
- [ ] `[S]` Ten partial receipts backflush exactly `QuantityPerUnit × Planned + PlannedScrap` in total.
- [ ] `[A]` Reversing a receipt whose output was shipped fails and moves nothing.

## Pitfalls

- **Order reads the live BOM at each receipt** → consumption changes mid-order → snapshot at release.
- **Backflush per receipt with `round()` of each share** → total drifts from the requirement → cumulative target minus issued.
- **Setting `CompletedQuantity = $value` from the client** → lost updates between two tablets → relative guarded increment.
- **Deleting a cancelled order with movements** → stock ledger references nothing → cancel only when nothing moved.

## Related

`domains/inventory/assembly-bom.md` · `domains/inventory/stock-ledger.md` · `domains/inventory/inventory-valuation.md` · `domains/manufacturing/production-costing.md` · `domains/manufacturing/shop-floor-tracking.md` · `backend/reliability/idempotency.md` · `backend/workflows/state-machines.md`
