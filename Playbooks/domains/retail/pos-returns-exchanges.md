# POS returns and exchanges at the counter

- **Situation:** a customer brings goods back to the shop (مرتجع / استبدال): scan the receipt, return some units, refund to the original tender, swap a size, pay or receive the difference, return without a receipt, non-returnable categories, return at another branch, an item bought on a promotion, "the cashier refunded cash for a card sale", "the same receipt was returned twice".
- **Skip when:** online returns with courier pickup (`domains/commerce/returns.md`, `domains/commerce/exchanges.md`); voiding a line before payment (`domains/restaurants/voids-refunds.md`).
- **Decision:** a counter return starts from the original receipt, raises `OrderLines.ReturnedQuantity` by a conditional update per line, refunds each unit's cumulative share of what was actually paid for that line (after discounts and overrides, VAT included), splits the money back over the original tenders through `RefundAllocations` with cash from today's open shift, restocks resellable units with a `Return` movement at the returning branch, and issues a return receipt; an exchange is the return and the new sale in one transaction, so only the difference moves. Window, category rules, no-receipt policy and the tender order are the owner's; the conditional quantity update, paid-share refunds and posting to today's shift are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One shop, returns with a receipt, cash refunds |
| Standard | Mixed tenders, exchanges, return at any branch, category rules, return receipts |
| Advanced | No-receipt returns with limits, serial-number checks, fraud alerts per customer |

## Rules

### Minimum — always, never cut

- The original order is found by `(TenantId, ReceiptNo)` and locked (`FOR UPDATE`); it must be `Closed` and inside the window counted in Cairo calendar days from its `BusinessDate` (default 14, tenant setting); else `409 RETURN_NOT_ALLOWED` or `409 RETURN_WINDOW_CLOSED`.
- Per line: `UPDATE "OrderLines" SET "ReturnedQuantity" = "ReturnedQuantity" + $q WHERE "TenantId" = $t AND "OrderId" = $o AND "Id" = $l AND "ReturnedQuantity" + $q <= "Quantity" RETURNING`; no row → `409 RETURN_QUANTITY_EXCEEDED`. Items are merged per line and sorted by id first; at most 200 items; quantity integer 1–9,999 pieces or 1–50,000 g → else `400 VALIDATION_FAILED`.
- Refund per line = `LineRefund` of `domains/commerce/returns.md` over the line's paid amount (`GrossMinor − DiscountMinor`), so units returned one by one sum exactly to what was paid; VAT reversed is the same cumulative share of the stored `TaxMinor` (`domains/billing/vat-egypt.md`), never recomputed at today's rate.
- Refunds post to today's open shift and business date (`PostCash(…, "Refund", −amount)`); the original day's Z stays as printed (`domains/retail/cashier-shift-z-report.md`).
- Refunds need `Pos.Refund`; above the owner's amount a manager approval verified on the server (`VerifyApprover`, not the requester) as in `domains/restaurants/voids-refunds.md`.

### Standard — adds

- Money goes back to the original tenders through `RefundAllocations (RefundId, PaymentId, AmountMinor)`, each capped by that payment's amount minus its earlier allocations, read with the order locked (`backend/data/money.md`). Default order: on-account (credit the ledger, `domains/retail/customer-credit-ledger.md`), gift card, card (terminal refund keyed by the refund id), then cash. Cash for a card payment only with the owner's rule and a manager.
- Return at another branch: allowed when the owner enables it; the refund and the `Return` movement post at the returning branch, the line stays on the original order.
- `Condition` per return line: `Resellable` → `MoveStock(+q, Reason = 'Return', ReferenceType = 'PosReturn', ReferenceId = ReturnId)`; `Damaged` → no sellable stock, a damage record for the write-off report (`domains/inventory/stock-ledger.md`).
- Category rule per product: `Returnable`, `ExchangeOnly`, `Final` (underwear, opened cosmetics, food); a `Final` line → `409 RETURN_NOT_ALLOWED` with the line id; `ExchangeOnly` refuses a money refund.
- Exchange: one transaction creates the return and a new `Retail` order whose first tender is `ExchangeCredit` = the return's refund; the customer pays the difference with normal tenders, or a negative difference is refunded by the allocation rule. A same-product size swap keeps the original paid price (owner's default); a different product is priced today.
- Promotions: a multi-item offer's discount is allocated over all qualifying lines (`domains/retail/pos-promotions.md`), so returning one item refunds its own paid share and the customer keeps the rest at their paid shares.
- A return receipt with its own number series references the original receipt; the e-receipt return document goes through the outbox (`domains/accounting/e-receipt-egypt.md`).

### Advanced — adds

- No-receipt return: store credit only, at the lowest price of the last 30 days, needs `Pos.ReturnNoReceipt` and a manager, limited per customer by `NormalizePhone` per 90 days.
- Serialised items (phones, appliances) must return the same serial that was sold (`domains/inventory/serial-numbers-warranty.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| 3 units at 100.00 with a 20.00 line discount (paid 280.00), returned one at a time | Refunds 93.33, 93.33, 93.34; sum 280.00 exactly |
| Fourth unit requested on that line | `409 RETURN_QUANTITY_EXCEEDED` |
| Paid 300.00 card + 200.00 cash, item of 250.00 returned | Card refund 250.00 by the default order; no cash leaves the drawer |
| Overridden line (list 49.00, sold at 45.00) | Refund 45.00, never the list price |
| Day 15 on a 14-day window, Cairo time | `409 RETURN_WINDOW_CLOSED`; a manager exception is a separate audited permission |
| Size M swapped for L of the same product, price raised since | No money moves; return movement M +1, sale movement L −1 |
| Exchange for a 380.00 item against a 280.00 credit | The customer pays 100.00; one exchange order, one return, one receipt each |
| 1,235 g of cheese, 600 g returned | Refund the cumulative share for 600 of 1,235 g; stock +600 g if resellable |
| Receipt number of another tenant, or of a branch where cross-branch returns are off | `404 ORDER_NOT_FOUND` |
| Data at 100×: 300 branches, 8,000 returns a day | Receipt lookup on unique `(TenantId, ReceiptNo)`; one conditional update per line by primary key under the order lock; reports by `(BranchId, BusinessDate)` |
| Twice / parallel: two tills return the same receipt line at once | The order lock serialises them; the conditional update lets only the remaining units through; the other gets `409 RETURN_QUANTITY_EXCEEDED` |
| Twice / parallel: "refund" retried after a timeout | Unique `(TenantId, IdempotencyKey)` on `Refunds` returns the first refund; cash moves once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ReturnAtCounter(Ctx: TPosCtx, ReceiptNo: string, Items: { OrderLineId: string; Quantity: number; Condition: "Resellable" | "Damaged" }[], Today: string, WindowOk: (BusinessDate: string) => boolean, CrossBranch: boolean) {
  if (Items.length === 0 || Items.length > 200) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Items", Code: "too_big", Params: { Max: 200 } }])
  return db.transaction(async (Tx) => {
    const [Order] = await Tx.select().from(Orders)
      .where(and(eq(Orders.TenantId, Ctx.TenantId), eq(Orders.ReceiptNo, ReceiptNo), eq(Orders.Type, "Retail"), CrossBranch ? undefined : eq(Orders.BranchId, Ctx.BranchId))).for("update")
    if (!Order) throw new AppError("ORDER_NOT_FOUND", 404)
    if (Order.Status !== "Closed") throw new AppError("RETURN_NOT_ALLOWED", 409)
    if (!WindowOk(Order.BusinessDate!)) throw new AppError("RETURN_WINDOW_CLOSED", 409)
    const [Ret] = await Tx.insert(Returns).values({ TenantId: Ctx.TenantId, OrderId: Order.Id, BranchId: Ctx.BranchId, BusinessDate: Today, CreatedBy: Ctx.UserId, IdempotencyKey: Ctx.RequestKey }).returning({ Id: Returns.Id })
    let Total = 0n
    for (const Item of MergeItems(Items)) {
      const [Line] = await Tx.update(OrderLines).set({ ReturnedQuantity: sql`${OrderLines.ReturnedQuantity} + ${Item.Quantity}` })
        .where(and(eq(OrderLines.TenantId, Ctx.TenantId), eq(OrderLines.OrderId, Order.Id), eq(OrderLines.Id, Item.OrderLineId), eq(OrderLines.Status, "Active"),
          sql`${OrderLines.ReturnedQuantity} + ${Item.Quantity} <= ${OrderLines.Quantity}`))
        .returning()
      if (!Line) throw new AppError("RETURN_QUANTITY_EXCEEDED", 409, { OrderLineId: Item.OrderLineId })
      const Paid = { Quantity: Line.Quantity, ReturnedQuantity: Line.ReturnedQuantity }
      const RefundMinor = LineRefund({ ...Paid, PaidMinor: Line.GrossMinor - Line.DiscountMinor }, Item.Quantity)
      const TaxMinor = LineRefund({ ...Paid, PaidMinor: Line.TaxMinor }, Item.Quantity)
      await Tx.insert(ReturnLines).values({ TenantId: Ctx.TenantId, ReturnId: Ret.Id, OrderLineId: Line.Id, Quantity: Item.Quantity, Condition: Item.Condition, RefundMinor, TaxMinor })
      if (Item.Condition === "Resellable") await MoveStock(Tx, { TenantId: Ctx.TenantId, BranchId: Ctx.BranchId, ProductId: Line.ProductId, Delta: Item.Quantity, Reason: "Return", ReferenceType: "PosReturn", ReferenceId: Ret.Id, UserId: Ctx.UserId })
      Total += RefundMinor
    }
    await AllocateRefundToTenders(Tx, Ctx, Order.Id, Ret.Id, Total)
    return { ReturnId: Ret.Id, RefundMinor: String(Total) }
  })
}
```

`MergeItems` and `LineRefund` are the ones in `domains/commerce/returns.md`; `MergeItems` sums duplicate line ids and sorts them. `AllocateRefundToTenders` locks the order's payments, writes `Refunds` and `RefundAllocations` in the default tender order, posts the cash part with `PostCash` on today's shift and enqueues card refunds through the outbox. A unique `(TenantId, IdempotencyKey)` on `Returns` makes a retried request fail inside the transaction, and the idempotency middleware answers it with the first result.

Other stacks: any ORM; the per-line conditional update and the cumulative share are the parts that must not change.

## Verify

- [ ] `[M]` Units returned one by one refund exactly the line's paid amount; one more unit fails.
- [ ] `[M]` Two parallel returns of the last unit: one succeeds.
- [ ] `[S]` A card-paid item is refunded to the card; cash refund for it needs a manager.
- [ ] `[S]` An even exchange moves stock both ways and no money; the Z shows the exchange and no net sale.
- [ ] `[A]` No-receipt returns stop at the per-customer limit.

## Pitfalls

- **Refund from today's shelf price** → customers profit from price rises → stored paid share.
- **Promo discount put only on the free item** → returning a paid item of a "2+1" refunds full price → allocate over qualifying lines.
- **Refund posted to the original shift** → closed shifts and printed Z reports change → today's shift.
- **Exchange done as two unrelated transactions** → refund given, new sale fails, money lost → one transaction.

## Related

`domains/commerce/returns.md` · `domains/restaurants/voids-refunds.md` · `domains/retail/pos-sale-flow.md` · `domains/retail/customer-credit-ledger.md` · `domains/retail/pos-promotions.md` · `backend/data/money.md` · `domains/inventory/stock-ledger.md`
