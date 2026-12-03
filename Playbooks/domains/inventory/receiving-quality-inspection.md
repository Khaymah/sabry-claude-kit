# Receiving quality inspection

- **Situation:** checking goods before they become sellable ("فحص البضاعة قبل الاستلام", "مراقبة الجودة"), a lot that fails inspection, accepting 95 of 100, short shelf life on arrival ("الصلاحية قربت"), cold-chain temperature at the door, sampling a big delivery instead of checking every unit, goods sitting in the inspection area for days, supplier quality scores, "the item was sold before QC passed it".
- **Skip when:** goods are accepted on a visual check at the door and entered straight into stock (`domains/inventory/purchase-orders-receiving.md`); returns from customers graded at the hub (`domains/logistics/reverse-logistics.md`).
- **Decision:** for items that require inspection, a goods receipt records what physically arrived (raising the PO line's `ReceivedQuantity`) but creates one `InspectionLines` row per receipt line instead of stock; the inspector's decision is one guarded update that splits the quantity into accepted and rejected, receives only the accepted part into stock at the receipt cost (`ReceiveAtCost`, referenced by the inspection line) and records the rejected part as a `ReceiptRejections` row that never entered stock, in one transaction. Which items need inspection, sampling tables and shelf-life minimums are owner settings and defaults when the project has none; goods under inspection never being sellable, and one decision per line, are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few regulated items (food, cosmetics, medicine) checked before sale |
| Standard | Inspection flag per item or supplier, accept/reject split, shelf-life minimum, rejections back to the supplier, pending report |
| Advanced | Sampling plans by lot size, inspector ≠ receiver, temperature logs, supplier quality scorecards, skip-lot for trusted suppliers |

## Rules

### Minimum — always, never cut

- `RequiresInspection` is resolved on the server from the supplier-item, then the item, then its category; the receiver cannot switch it off on the receipt.
- Goods under inspection are not in `StockLevels`: no sale, reservation, transfer or pick can touch them. They appear only in the "pending inspection" list with quantity and receipt cost.
- The decision is `UPDATE "InspectionLines" SET "Status" = 'Decided', "AcceptedQuantity" = $a, "RejectedQuantity" = $r … WHERE "TenantId" = $t AND "Id" = $id AND "Status" = 'Pending' RETURNING`; no row → `409 INSPECTION_ALREADY_DECIDED`. `CHECK ("AcceptedQuantity" + "RejectedQuantity" = "Quantity")` once decided.
- Accepted quantity enters stock through `ReceiveAtCost` with `Reason = 'Receive'`, `ReferenceType = 'InspectionLine'`, `ReferenceId` = the inspection line id, at `UnitCostMinor × accepted` from the receipt line (`domains/inventory/inventory-valuation.md`); its inventory entry follows from that movement as the valuation playbook says.
- `Accepted` and `Rejected` are integers ≥ 0 that add up to the line quantity; a rejection needs a reason code (`Damaged`, `WrongItem`, `ShortShelfLife`, `TemperatureBreach`, `FailedSpec`) → else `400 VALIDATION_FAILED` with `Details`. Inspection lines of another tenant or a branch outside the user's list → `404`.

### Standard — adds

- With inspection on, the PO over-receipt guard counts `ReceivedQuantity − RejectedQuantity`, so the supplier can resend rejected units on the same line; the decision raises `PurchaseOrderLines.RejectedQuantity` in its transaction.
- Rejected goods are returned from the inspection area with a rejection note to the supplier (no stock movement, they were never stock); the supplier's bill is matched to accepted quantity only (`domains/accounting/accounts-payable.md` three-way match).
- Shelf life at receipt: for batch items the receipt's expiry must leave at least the product's `MinShelfLifeDays` (or `MinShelfLifeBps` of total life) → otherwise the inspector can only reject with `ShortShelfLife` or accept with an override permission and a reason (`domains/inventory/batches-expiry.md`).
- Pending report: every open inspection line with age, supplier and value; lines older than the owner's limit (default 48 hours) alert the warehouse manager. At month end, the pending value is listed for the accountant, who decides whether to accrue it.
- Counts exclude the inspection area; it is reconciled against open inspection lines instead (`domains/inventory/stock-counts.md`).
- Supplier score per period: rejected ÷ received quantity and value, by reason (`domains/inventory/supplier-price-lists.md` shows it next to the supplier's price).

### Advanced — adds

- Sampling: the plan (lot-size range → sample size → acceptance number) is a tenant table entered from the standard the owner follows (ISO 2859-1 style); the inspector records defects in the sample, and the system proposes accept-all or reject-all for the lot; the decision still goes through the same guarded update.
- Inspector ≠ receiver for regulated goods, checked on the server.
- Temperature readings at arrival stored per receipt; a reading outside the item's range forces `TemperatureBreach` unless overridden by a permitted role.
- Skip-lot: a supplier-item with N consecutive clean lots is inspected every k-th lot; one failure resets it.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 100 received, 95 accepted, 5 rejected `Damaged` | Stock +95 at 95 × unit cost; rejection row of 5; PO line `RejectedQuantity` 5 |
| Ordered 100, tolerance 0, 5 rejected, supplier resends 5 | Guard sees 100 − 5 + 5 ≤ 100: the replacement receipt is accepted |
| Cashier tries to sell an item that is only in inspection | `409 OUT_OF_STOCK`; pending goods are not in `StockLevels` |
| Batch arrives with 20 days left, `MinShelfLifeDays` 90 | Accept blocked; reject `ShortShelfLife`, or accept with override permission and reason, audited |
| Accepted 60 + rejected 30 on a line of 100 | `400 VALIDATION_FAILED`: the split must equal 100 |
| Inspection line id of another tenant | `404` |
| Receipt on 31 March 22:00 Cairo, decided on 2 April | Stock and its value enter on 2 April; the 31 March pending report lists the line for the accountant |
| Supplier bill for 100 when 95 were accepted | Bill held in match exception for 5 units (`domains/accounting/accounts-payable.md`) |
| Data at 100× (3,000 inspection lines a day, 40 inspectors) | Pending list on partial index `(TenantId, BranchId, CreatedAt) WHERE "Status" = 'Pending'`; each decision is one row update plus one receive |
| Twice / parallel: two inspectors decide the same line | Guarded `Status = 'Pending'` update: one wins, the other gets `409 INSPECTION_ALREADY_DECIDED`; stock rises once |
| Decision request retried after a timeout | Same guard: the retry gets 409 and the client reloads the decided line; never a second receipt |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function DecideInspection(Db: Db, Ctx: Ctx, LineId: string, Input: { Accepted: number; Rejected: number; RejectReason?: string }) {
  const { Accepted, Rejected } = Input
  if (![Accepted, Rejected].every((Q) => Number.isSafeInteger(Q) && Q >= 0 && Q <= 1_000_000) || (Rejected > 0 && !Input.RejectReason)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Rejected", Code: "invalid" }])
  return Db.transaction(async (Tx) => {
    const [Line] = await Tx.update(InspectionLines)
      .set({ Status: "Decided", AcceptedQuantity: Accepted, RejectedQuantity: Rejected, DecidedBy: Ctx.UserId, DecidedAt: new Date() })
      .where(and(eq(InspectionLines.TenantId, Ctx.TenantId), eq(InspectionLines.Id, LineId), eq(InspectionLines.Status, "Pending"),
        inArray(InspectionLines.BranchId, Ctx.BranchIds), sql`${InspectionLines.Quantity} = ${Accepted + Rejected}`))
      .returning({ BranchId: InspectionLines.BranchId, VariantId: InspectionLines.VariantId, UnitCostMinor: InspectionLines.UnitCostMinor, PurchaseOrderLineId: InspectionLines.PurchaseOrderLineId })
    if (!Line) {
      const [Exists] = await Tx.select({ Status: InspectionLines.Status }).from(InspectionLines)
        .where(and(eq(InspectionLines.TenantId, Ctx.TenantId), eq(InspectionLines.Id, LineId), inArray(InspectionLines.BranchId, Ctx.BranchIds)))
      if (!Exists) throw new AppError("INSPECTION_NOT_FOUND", 404)
      if (Exists.Status !== "Pending") throw new AppError("INSPECTION_ALREADY_DECIDED", 409)
      throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Accepted", Code: "split_mismatch" }])
    }
    if (Accepted > 0) await ReceiveAtCost(Tx, { TenantId: Ctx.TenantId, BranchId: Line.BranchId, VariantId: Line.VariantId, Quantity: Accepted,
      TotalCostMinor: Line.UnitCostMinor * BigInt(Accepted), Reason: "Receive", ReferenceType: "InspectionLine", ReferenceId: LineId, UserId: Ctx.UserId })
    if (Rejected > 0) {
      await Tx.insert(ReceiptRejections).values({ TenantId: Ctx.TenantId, InspectionLineId: LineId, Quantity: Rejected, Reason: Input.RejectReason as string, CreatedBy: Ctx.UserId })
      if (Line.PurchaseOrderLineId) await Tx.update(PurchaseOrderLines).set({ RejectedQuantity: sql`${PurchaseOrderLines.RejectedQuantity} + ${Rejected}` })
        .where(and(eq(PurchaseOrderLines.TenantId, Ctx.TenantId), eq(PurchaseOrderLines.Id, Line.PurchaseOrderLineId)))
    }
    return { Accepted, Rejected }
  })
}
```

The quantity check sits in the `UPDATE`'s `WHERE`, so a wrong split decides nothing; the follow-up `SELECT` only chooses the error. `RejectReason` is validated against the closed list at the edge (schema omitted). `UnitCostMinor` is `bigint` copied from the receipt line. Typechecked against drizzle-orm 0.44.7.

Other stacks: Odoo's 3-step receipt (input → quality → stock) models the inspection area as a location; that works too, as long as the location is never sellable and is valued as the accountant decides.

## Verify

- [ ] `[M]` An item under inspection cannot be sold, reserved or transferred.
- [ ] `[M]` Deciding the same line twice in parallel raises stock once.
- [ ] `[S]` A rejected quantity can be re-delivered on the same PO line without passing the tolerance.
- [ ] `[S]` The supplier bill matches accepted quantity only.
- [ ] `[S]` A batch below the minimum shelf life cannot be accepted without the override permission.
- [ ] `[A]` A lot whose sample has more defects than the acceptance number is proposed for rejection in full.

## Pitfalls

- **Receiving into stock and "blocking" with a flag the till ignores** → uninspected goods sold → keep them out of `StockLevels`.
- **Rejected units written off from stock** → stock and value move for goods never owned in stock → rejection row, no movement.
- **Over-receipt guard on raw `ReceivedQuantity`** → replacements for rejected goods are refused → subtract rejected.
- **Inspection with no age alert** → goods wait for weeks and suppliers are paid late → pending report.

## Related

`domains/inventory/purchase-orders-receiving.md` · `domains/inventory/inventory-valuation.md` · `domains/inventory/batches-expiry.md` · `domains/inventory/supplier-returns.md` · `domains/accounting/accounts-payable.md` · `domains/inventory/stock-counts.md` · `domains/inventory/supplier-price-lists.md`
