# Subcontract manufacturing

- **Situation:** sending material to an outside workshop to be made, painted, plated, printed or packed ("تشغيل لدى الغير", "مشغل خارجي"), "how much of our fabric is at the sewing workshop?", paying the workshop per piece, the workshop returns fewer pieces than the fabric allows, an outsourced step in the middle of a routing, and the reverse: processing a customer's own material for a fee ("تشغيل للغير").
- **Skip when:** we simply buy finished goods from a supplier who uses his own material (normal purchasing, `domains/inventory/purchase-orders-receiving.md`); construction subcontractors paid by progress claims (`domains/construction/subcontractor-progress-claims.md`).
- **Decision:** material sent to a subcontractor stays our stock and our value at a location of kind `Subcontractor` (one per supplier), moved there and back by transfers at cost; a subcontract order holds the output, the service price per unit, the component quantities snapshotted from the BOM and an allowed scrap rate; each receipt of finished goods consumes the components at the vendor location by a cumulative target and receives the output at components' cost plus service, crediting an accrual cleared by the vendor's bill; differences between what the vendor should hold and what he reports are settled by an explicit reconciliation, never by silent adjustment. Prices, allowances and accounts the owner or accountant states win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One workshop, whole product made outside, material sent and output received |
| Standard | Several vendors, partial receipts, allowed scrap, accrual and bill matching, vendor stock statement |
| Advanced | Outsourced operations inside a routing, lot-tracked material at the vendor, processing customer-owned material |

## Rules

### Minimum — always, never cut

- Material at the vendor is never written off when it leaves: a `TransferOut` from our store and a `TransferIn` to the vendor location at the same cost (`domains/inventory/transfers.md`); stock value company-wide does not change.
- Each vendor location is a `BranchId` the planner can read but nobody can sell from; sales and picking queries exclude locations of kind `Subcontractor`.
- Receipt quantities are integers 1–10,000,000; the order's `ReceivedQuantity` rises by a guarded update `WHERE "ReceivedQuantity" + $q <= "OrderedQuantity" + "OverTolerance"` → else `409 OVER_RECEIPT`.
- Orders, components, vendor locations and suppliers load through the tenant filter; another tenant's order id → `404`.
- A component missing at the vendor location when a receipt consumes it → `409 OUT_OF_STOCK` and the whole receipt rolls back: record the missing shipment or the reconciliation first; the vendor location never goes negative.

### Standard — adds

- Component consumption per receipt is cumulative: target `ceil(QuantityPerUnit × Received × (10,000 + AllowedScrapBps) ÷ 10,000)` minus already consumed, so ten partial receipts consume exactly the allowance.
- Output value = consumed components' cost (from the movements) + `ServicePriceMinor × quantity`; journal: debit `FinishedGoods`, credit `RawMaterials` (component cost) and `GoodsReceivedNotBilled` (service), posted once per receipt with `Purpose = 'SubcontractReceipt'` (`domains/accounting/general-ledger.md`).
- The vendor's bill matches received quantity × agreed price; it clears `GoodsReceivedNotBilled`; a price difference is split as in `domains/inventory/inventory-valuation.md`: the share of units still on hand goes into the output's `ValueMinor` by a zero-quantity `CostAdjustment`, the share of units already sold to the COGS variance. Withholding tax on the service follows `domains/accounting/withholding-tax-egypt.md` (confirm the rate with the accountant).
- Vendor stock statement: sent − consumed − returned = expected on hand at the vendor, per component; the vendor's count is entered as a reconciliation document; a shortage is charged back to the vendor (a debit note) or written off with approval (`domains/inventory/scrap-write-offs.md`); an excess is investigated, never auto-received.
- Leftover material comes back by a transfer at cost; closing an order with material still at the vendor needs an explicit choice: return, keep for the next order, or reconcile.
- Received goods may go to inspection first (`domains/manufacturing/quality-control-ncr.md`); rejected units are returned to the vendor for rework at no service charge, tracked on the same order.

### Advanced — adds

- Outsourced operation: a routing step flagged `IsSubcontracted` creates the subcontract order at release; the semi-finished item is sent out and its return confirms that operation (`domains/manufacturing/shop-floor-tracking.md`).
- Lot-tracked material keeps its batch at the vendor location; consumption names the batches, so genealogy links the output lot to them (`domains/manufacturing/lot-traceability-recall.md`).
- Customer-owned material for toll processing is received at zero value like consignment (`domains/inventory/consignment-stock.md`); we invoice the processing fee and any of our own components added, never the customer's material.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 1,000 m of fabric sent (base unit cm), 250 cm per shirt, 2% allowance; vendor returns 390 shirts | Consumes `ceil(250 × 390 × 10,200 ÷ 10,000)` = 99,450 cm (994.5 m); 5.5 m expected back or reconciled |
| Second partial receipt of 10 shirts | Cumulative target 102,000 cm minus 99,450 consumed → consumes 2,550 cm |
| Receipt of 420 shirts with fabric for 392 at the vendor (420 × 255 = 107,100 cm needed, 100,000 there) | `409 OUT_OF_STOCK`; nothing moves; record a missing shipment or a reconciliation first |
| Receipt above ordered quantity plus tolerance | `409 OVER_RECEIPT`; nothing moves |
| Vendor reports 3 m on hand when 5 m are expected | Reconciliation document: 2 m charged back or written off with approval; no silent adjustment |
| Vendor bill at 26.00 per shirt for 400 shirts, order at 25.00, 100 shirts still on hand | Difference 400.00: 100.00 into the shirts' `ValueMinor` (zero-quantity `CostAdjustment`), 300.00 to the COGS variance |
| Picker tries to sell stock held at a subcontractor location | Not offered by availability; direct request → `409 OUT_OF_STOCK` |
| Subcontract order id of another tenant | `404`; nothing received |
| Data at 100× (300 vendors, 20,000 open orders, vendor statement for one vendor with 900 components) | Statement grouped in SQL by component over movements at that vendor location, indexed `(TenantId, BranchId, ProductId, CreatedAt)`; one query, not one per component |
| Twice / parallel: receipt retried with the same `Idempotency-Key` | Receipt row unique on `(TenantId, IdempotencyKey)`; the replay returns the first receipt id, no second consumption or output; same key with another order or quantity → `422 IDEMPOTENCY_KEY_REUSED` |
| Twice / parallel: two receivers book the last 50 shirts | Guarded update on `ReceivedQuantity`: one succeeds, the other `409 OVER_RECEIPT` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ReceiveFromSubcontractor(Ctx: TCtx, OrderId: string, In: { Quantity: number; IdempotencyKey: string; Today: string }) {
  if (!Number.isSafeInteger(In.Quantity) || In.Quantity < 1 || In.Quantity > 10_000_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Quantity", Code: "out_of_range" }])
  return db.transaction(async (Tx) => {
    const [Receipt] = await Tx.insert(SubcontractReceipts).values({ TenantId: Ctx.TenantId, SubcontractOrderId: OrderId, Quantity: In.Quantity, IdempotencyKey: In.IdempotencyKey, CreatedBy: Ctx.UserId })
      .onConflictDoNothing().returning({ Id: SubcontractReceipts.Id })
    if (!Receipt) {
      const [Prior] = await Tx.select().from(SubcontractReceipts).where(and(eq(SubcontractReceipts.TenantId, Ctx.TenantId), eq(SubcontractReceipts.IdempotencyKey, In.IdempotencyKey)))
      if (Prior.SubcontractOrderId !== OrderId || Prior.Quantity !== In.Quantity) throw new AppError("IDEMPOTENCY_KEY_REUSED", 422)
      return { Replayed: true, ReceiptId: Prior.Id }
    }
    const [Order] = await Tx.update(SubcontractOrders).set({ ReceivedQuantity: sql`${SubcontractOrders.ReceivedQuantity} + ${In.Quantity}` })
      .where(and(eq(SubcontractOrders.TenantId, Ctx.TenantId), eq(SubcontractOrders.Id, OrderId), eq(SubcontractOrders.Status, "Open"), inArray(SubcontractOrders.ReceiveBranchId, Ctx.BranchIds),
        sql`${SubcontractOrders.ReceivedQuantity} + ${In.Quantity} <= ${SubcontractOrders.OrderedQuantity} + ${SubcontractOrders.OverTolerance}`))
      .returning()
    if (!Order) {
      const [Found] = await Tx.select({ Status: SubcontractOrders.Status }).from(SubcontractOrders)
        .where(and(eq(SubcontractOrders.TenantId, Ctx.TenantId), eq(SubcontractOrders.Id, OrderId), inArray(SubcontractOrders.ReceiveBranchId, Ctx.BranchIds)))
      throw !Found ? new AppError("SUBCONTRACT_ORDER_NOT_FOUND", 404) : new AppError(Found.Status === "Open" ? "OVER_RECEIPT" : "INVALID_TRANSITION", 409)
    }
    const Lines = await Tx.select().from(SubcontractComponents)
      .where(and(eq(SubcontractComponents.TenantId, Ctx.TenantId), eq(SubcontractComponents.SubcontractOrderId, OrderId)))
      .orderBy(SubcontractComponents.ComponentVariantId)
    let ComponentCost = 0n
    for (const L of Lines) {
      const Target = (BigInt(L.QuantityPerUnit) * BigInt(Order.ReceivedQuantity) * BigInt(10_000 + Order.AllowedScrapBps) + 9_999n) / 10_000n
      const Qty = Number(Target) - L.ConsumedQuantity
      if (Qty <= 0) continue
      const Issued = await IssueAtAverage(Tx, { TenantId: Ctx.TenantId, BranchId: Order.VendorBranchId, VariantId: L.ComponentVariantId, Quantity: Qty, Reason: "Consumption", ReferenceType: "SubcontractReceipt", ReferenceId: Receipt.Id, UserId: Ctx.UserId })
      ComponentCost += Issued.TotalCostMinor
      await Tx.update(SubcontractComponents).set({ ConsumedQuantity: sql`${SubcontractComponents.ConsumedQuantity} + ${Qty}` })
        .where(and(eq(SubcontractComponents.TenantId, Ctx.TenantId), eq(SubcontractComponents.Id, L.Id)))
    }
    const Service = Order.ServicePriceMinor * BigInt(In.Quantity)
    await ReceiveAtCost(Tx, { TenantId: Ctx.TenantId, BranchId: Order.ReceiveBranchId, VariantId: Order.OutputVariantId, Quantity: In.Quantity, TotalCostMinor: ComponentCost + Service, Reason: "Production", ReferenceType: "SubcontractReceipt", ReferenceId: Receipt.Id, UserId: Ctx.UserId })
    const A = await MappedAccounts(Tx, Ctx.TenantId, ["FinishedGoods", "RawMaterials", "GoodsReceivedNotBilled"])
    if (ComponentCost + Service > 0n) await PostDocument(Tx, Ctx.TenantId, { Type: "SubcontractReceipt", Id: Receipt.Id, Purpose: "SubcontractReceipt", Date: In.Today }, [
      { AccountId: A.FinishedGoods, DebitMinor: ComponentCost + Service, CreditMinor: 0n },
      ...(ComponentCost > 0n ? [{ AccountId: A.RawMaterials, DebitMinor: 0n, CreditMinor: ComponentCost }] : []),
      ...(Service > 0n ? [{ AccountId: A.GoodsReceivedNotBilled, DebitMinor: 0n, CreditMinor: Service }] : []),
    ])
    return { Replayed: false, ReceiptId: Receipt.Id, ComponentCost, Service }
  })
}
```

The receipt insert is the idempotency guard; the guarded update locks the order row so parallel receipts compute the cumulative target in turn. Components are issued from the vendor location in variant order; a shortage there throws `409 OUT_OF_STOCK` and rolls back the receipt, the counter and the claim. Zero lines are skipped, and a receipt worth zero posts no journal, so `PostDocument` never sees a zero-amount line. `In.Today` is the tenant's local date; `GoodsReceivedNotBilled` is a mapping role the accountant assigns.

Other stacks: ERPs call this "subcontracting PO with components provided"; whatever the tool, keep the vendor location as our stock and the consumption tied to receipts.

## Verify

- [ ] `[M]` Sending material to a vendor leaves company stock value unchanged.
- [ ] `[M]` A receipt with too little material at the vendor moves nothing.
- [ ] `[S]` Ten partial receipts consume exactly `QuantityPerUnit × received × (1 + allowance)` rounded up once.
- [ ] `[S]` Output value equals components consumed plus service; the accrual equals service × units received.
- [ ] `[A]` A lot sent to the vendor appears in the genealogy of the output lot.

## Pitfalls

- **Material "issued" to the vendor as a consumption when it leaves** → stock and value vanish months before the goods return → transfer to a vendor location.
- **Output valued at the service price only** → finished goods carry no material cost → components plus service.
- **Shortages at the vendor fixed by a quiet stock adjustment** → the vendor is never charged → reconciliation document with approval.
- **Vendor location sellable** → goods at the workshop sold online → exclude subcontractor locations in availability.

## Related

`domains/inventory/transfers.md` · `domains/inventory/consignment-stock.md` · `domains/inventory/inventory-valuation.md` · `domains/manufacturing/production-orders.md` · `domains/manufacturing/work-centres-routing.md` · `domains/accounting/accounts-payable.md` · `domains/accounting/withholding-tax-egypt.md`
