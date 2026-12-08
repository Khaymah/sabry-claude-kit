# Order editing after placement

- **Situation:** the customer or support changes a placed order: add or remove an item, change quantity or size, change the delivery address, "عايز ازود قطعة على الاوردر", "the customer paid and then asked to add something", charge or refund the difference, edit while the warehouse is already picking.
- **Skip when:** orders are never changed after placement (cancel and reorder is the policy); POS checks still open at the table (`domains/restaurants/pos-orders.md`).
- **Decision:** an edit is an `OrderEdits` document applied in one transaction only while the order is in an editable status and at the expected `Version`: unchanged lines keep their placement prices and discounts, added lines are priced at the edit's `Now`, stock moves by the difference, totals are recomputed and the money difference becomes either a new payment request or a partial refund created after commit, keyed by the edit id. Editable statuses, who may edit and the codes the project already uses win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Staff edits before payment or for COD orders only |
| Standard | Edits after online payment, customer self-service edits within a window, address changes |
| Advanced | Edits after the label or e-invoice exists, multi-warehouse re-allocation, approval for large changes |

## Rules

### Minimum — always, never cut

- The order is changed only by `UPDATE "Orders" … WHERE "TenantId" = $t AND "Id" = $id AND "Version" = $v AND "Status" IN (<editable>)` (Drizzle: `inArray`), with the editable list as a constant in code (default `Pending`, `Paid`: before the warehouse moves it to `Processing`, statuses of `domains/commerce/order-state-machine.md`); no row → re-read: wrong status → `409 ORDER_NOT_EDITABLE`, else `409 EDIT_CONFLICT` (`backend/data/concurrency.md`).
- Customers load their order with `CustomerId` from the session in the query; another customer's or tenant's order → `404`.
- Edit input validated at the edge: line ids belong to this order, quantities integers 0–per-line cap, at most 100 changed lines, address fields bounded → else `400 VALIDATION_FAILED` with each failing field in `Details` (`backend/api/error-format.md`).
- Stock moves by the difference only, through the ledger, in the same transaction (`domains/inventory/stock-ledger.md`); an increase without stock → `409 OUT_OF_STOCK` and nothing changes.
- Existing lines keep their stored `UnitPriceMinor` and discount allocations; never reprice the whole order from today's catalog.

### Standard — adds

- `OrderEdits(Id, TenantId, OrderId, FromVersion, Changes jsonb, OldTotalMinor, NewTotalMinor, DeltaMinor, Status, CreatedBy)`; the previous lines are kept as a revision (`OrderLineRevisions`) so the history shows what changed.
- Order-level offers and coupons are re-evaluated with the rule versions stored on the order, not today's rules (`domains/commerce/promotions-pricing-rules.md`); a coupon whose minimum is no longer met is removed and the response says so.
- Shipping fee is recomputed only when the address governorate or the weight band changes (`domains/commerce/shipping.md`).
- `DeltaMinor > 0` on a paid order → the status stays, `BalanceDueMinor` is set to the difference and fulfilment is held while it is above zero; a new payment request keyed by the edit id; the added stock is reserved with an expiry, and an unpaid difference reverts the edit by a compensating edit.
- `DeltaMinor < 0` on a paid order → a refund row in the same transaction, capped at what is still refundable with the payment locked (`domains/billing/refunds.md`); the gateway call runs after commit with idempotency key `edit:<EditId>` (`domains/payments-egypt/gateway-refunds-voids.md`).
- COD orders: the new COD amount is pushed to the courier after commit; if the label is already created and the courier cannot update it, the edit is refused with `409 ORDER_NOT_EDITABLE`.
- Every edit is audit-logged with actor and reason (`backend/data/audit-log.md`).

### Advanced — adds

- Once an e-invoice is issued, edits are a credit note plus a new invoice (`domains/accounting/credit-notes.md`), never an edit of the issued document.
- Edits above a configured amount by support need approval (`backend/workflows/approvals.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Edit while the warehouse already moved the order to `Processing` | Guarded update finds no editable row → `409 ORDER_NOT_EDITABLE`; cancelling the unshipped units from then on is the guarded `CancelledQuantity` flow of `domains/commerce/split-shipments-fulfilment.md`, not an edit |
| Two support agents edit the same order with `Version` 4 | First commits and makes it 5; second → `409 EDIT_CONFLICT` with the current order |
| Customer adds an item to an order paid by card | `BalanceDueMinor` = the difference, fulfilment held; payment link created after commit; unpaid after the hold expiry → compensating edit restores lines and stock |
| Customer removes one of two items of a paid order | Refund of that line's paid share from stored allocations, keyed `edit:<EditId>`; stock returned |
| Removing an item drops the order below the free-shipping threshold | Shipping fee added back by the stored rule; the refund is net of it, shown before confirmation |
| Quantity `-1`, `1.5`, a line id of another order, 1,000 changed lines | `400 VALIDATION_FAILED` with `Details` per field (e.g. `Changes.0.Quantity`), nothing changed |
| Customer edits another customer's order id or another tenant's | `404` |
| Price of an untouched line changed in the catalog since placement | Untouched line keeps its placement price; only added lines use today's price |
| Order placed before `Version` existed (null) | Migration sets `Version = 0`; the guard treats it like any other value |
| Data at 100× (order with 500 lines, 20 edits) | Only changed lines are written, in one `UPDATE … FROM (VALUES …)`; history reads `OrderLineRevisions` by `(OrderId, EditId)` |
| Twice / parallel: the same edit request retried after a timeout | `Idempotency-Key` returns the first `OrderEdits` row; stock and refund happen once |

## Example — Standard, Bun + Hono + Drizzle

```ts
const EditableStatuses = ["Pending", "Paid"] as const

export async function ApplyEdit(Ctx: { TenantId: string; UserId: string; Now: Date }, OrderId: string, Version: number, Changes: TLineChange[]) {
  if (Changes.length === 0 || Changes.length > 100) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Changes", Code: "out_of_range", Params: { Min: 1, Max: 100 } }])
  const Edit = await db.transaction(async (Tx) => {
    const [Order] = await Tx.update(Orders)
      .set({ Version: sql`${Orders.Version} + 1` })
      .where(and(eq(Orders.TenantId, Ctx.TenantId), eq(Orders.Id, OrderId), eq(Orders.Version, Version), inArray(Orders.Status, [...EditableStatuses])))
      .returning()
    if (!Order) {
      const [Current] = await Tx.select({ Status: Orders.Status }).from(Orders).where(and(eq(Orders.TenantId, Ctx.TenantId), eq(Orders.Id, OrderId)))
      if (!Current) throw new AppError("ORDER_NOT_FOUND", 404)
      throw new AppError(EditableStatuses.includes(Current.Status as never) ? "EDIT_CONFLICT" : "ORDER_NOT_EDITABLE", 409)
    }
    const Lines = await Tx.select().from(OrderLines).where(and(eq(OrderLines.TenantId, Ctx.TenantId), eq(OrderLines.OrderId, OrderId))).orderBy(OrderLines.Id)
    const Plan = PlanEdit(Order, Lines, Changes, Ctx.Now)
    await SnapshotLines(Tx, Ctx.TenantId, OrderId, Lines)
    await ApplyStockDeltas(Tx, Ctx.TenantId, Order.BranchId, Plan.StockDeltas, OrderId)
    await WriteLines(Tx, Ctx.TenantId, OrderId, Plan.Lines)
    await Tx.update(Orders).set({ ...Plan.Totals, BalanceDueMinor: Plan.DeltaMinor > 0n && Order.PaidMinor > 0n ? Plan.DeltaMinor : 0n })
      .where(and(eq(Orders.TenantId, Ctx.TenantId), eq(Orders.Id, OrderId)))
    const [Row] = await Tx.insert(OrderEdits).values({ TenantId: Ctx.TenantId, OrderId, FromVersion: Version, Changes, OldTotalMinor: Order.TotalMinor, NewTotalMinor: Plan.Totals.TotalMinor, DeltaMinor: Plan.DeltaMinor, CreatedBy: Ctx.UserId }).returning()
    if (Plan.DeltaMinor < 0n && Order.PaidMinor > 0n) await CreateRefund(Tx, Ctx.TenantId, OrderId, -Plan.DeltaMinor, `edit:${Row.Id}`)
    await Enqueue(Tx, Ctx.TenantId, "OrderEdit.Settle", { EditId: Row.Id }, `edit:${Row.Id}`)
    return Row
  })
  return Edit
}
```

`PlanEdit` is pure: it throws `400 VALIDATION_FAILED` for line ids not on the order and keeps stored prices for untouched lines. `CreateRefund` is the one from `domains/billing/refunds.md` (payment locked, `409 REFUND_EXCEEDS_PAID` above what is left). `Enqueue` (`backend/reliability/background-jobs.md`) writes the `Outbox` row in the edit's transaction; its job creates the gateway refund or payment link after commit, so a crash cannot lose it. The route sits behind the idempotency middleware; a retry that bypasses it hits the `Version` guard and gets `409 EDIT_CONFLICT`, never a second edit. Customer routes add `CustomerId` from the session to both `WHERE` clauses.

Other stacks: same shape; the essentials are the version-and-status guard in one `UPDATE` and the settlement after commit.

## Verify

- [ ] `[M]` Editing an order in `Processing` returns 409 and changes no stock.
- [ ] `[M]` Untouched lines keep their placement price after a catalog price change.
- [ ] `[S]` Two parallel edits with the same `Version`: one succeeds, one 409.
- [ ] `[S]` Removing a paid line creates one refund keyed by the edit id, even when retried.
- [ ] `[A]` Editing after e-invoice issue produces a credit note and a new invoice, not an edited invoice.

## Pitfalls

- **Reprice the whole order on edit** → customer loses the sale price on items they did not touch → keep stored prices.
- **Gateway refund inside the transaction** → locks held during network calls, double refunds on retry → refund row in, call after commit.
- **Status checked in JS, then update** → edit lands after picking started → status in the `WHERE`.
- **Delete and re-insert all lines** → returns and reviews lose their line ids → update changed lines, keep revisions.

## Related

`domains/commerce/order-state-machine.md` · `domains/commerce/cart-checkout.md` · `domains/commerce/promotions-pricing-rules.md` · `domains/inventory/stock-ledger.md` · `backend/reliability/idempotency.md` · `backend/data/audit-log.md`
