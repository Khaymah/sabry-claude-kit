# POS orders (dine-in checks)

- **Situation:** a restaurant or café POS: open orders per table (شيك / ترابيزة مفتوحة), several waiters adding items, editing before sending to the kitchen, splitting the bill (قسم الحساب), merging or moving tables, takeaway and delivery orders, closing with cash, card or both, service charge and VAT.
- **Skip when:** online ordering with a cart and checkout and no table service: `domains/commerce/cart-checkout.md`.
- **Decision:** an open order is a header plus line rows priced on the server at the moment each line is added; totals are always recomputed from lines in the transaction that changes them; lines are freely editable until sent to the kitchen and only voidable after (`domains/restaurants/kitchen-tickets.md`); split and merge move lines and payments between orders inside one transaction, and close is a guarded transition that requires payments to cover the total. Service charge, tax order, table rules and codes the owner states or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One branch, one terminal, takeaway or simple table orders |
| Standard | Several waiters and terminals, split and merge, mixed tenders, several branches |
| Advanced | Offline terminals, handhelds per waiter, hundreds of orders per hour per branch |

## Rules

### Minimum — always, never cut

- `Orders (TenantId, BranchId, ShiftId, BusinessDate, TableId, Type, Status, SubtotalMinor, ServiceMinor, TaxMinor, TotalMinor, Version)` and `OrderLines (OrderId, ItemId, NameSnapshot, UnitPriceMinor, Quantity, Status, SentAt)`; amounts `bigint` piasters (`backend/data/money.md`).
- The client sends item ids, modifiers and quantities only; the server sets prices from the menu at add time (`domains/restaurants/menu-modifiers.md`). A price in the request body is ignored or rejected.
- Totals are recomputed from non-voided lines in the same transaction as any line change; never `Total = Total + X` from the client.
- Every query filters `TenantId` and the user's allowed `BranchId` (`backend/auth/scoped-access.md`).
- `BusinessDate` comes from the open shift, not the calendar: an order at 01:30 belongs to the previous business day if the shift is still open.

### Standard — adds

- One open dine-in order per table by default: partial unique index `(BranchId, TableId) WHERE "Status" = 'Open' AND "TableId" IS NOT NULL`. Seat-level checks, if the owner wants them, are separate orders with a `SeatNo`.
- Adding lines is an insert (two waiters adding at once never conflict); editing or removing an unsent line is guarded by `"SentAt" IS NULL`; header edits (table, guests, discount) use the order's `Version` → `409 EDIT_CONFLICT`.
- Service charge and VAT default for Egyptian dine-in: service 12% on the subtotal, then 14% VAT on subtotal + service, each rounded half-up once at order level. Confirm both with the owner's accountant; takeaway usually has no service.
- Split by items: selected lines move to a new order (`ParentOrderId`) in one transaction. Split equally or by amount: a `SplitShares` set whose parts sum exactly to the total (remainder on the last part), each paid separately; the order closes when all shares are paid.
- Merge tables: lines and existing payments of the source move to the target order, source becomes `Merged` with `MergedIntoId`; both orders locked in id order.
- Move table: guarded update of `TableId`; target table occupied → `409 TABLE_OCCUPIED` (the UI offers merge).
- Close: lock the order, require `SUM(Payments) >= TotalMinor`; cash change = paid cash − remaining due, recorded on the payment; `Open → Closed` in a guarded update; the receipt number is assigned in this transaction (`domains/restaurants/receipts.md`).
- Payments are rows per tender (`Cash`, `Card`, `Wallet`, `InstaPay`); cash payments post to the open drawer shift (`domains/restaurants/cash-drawer-shifts.md`).

### Advanced — adds

- Terminals work offline with client-generated ids (`domains/restaurants/offline-pos.md`).
- Live table map pushed over WebSocket/SSE from committed changes only.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two waiters add items to table 7 at the same second | Both lines inserted; totals recomputed in each transaction under the order's row lock; final total includes both |
| Waiter edits quantity of a line the kitchen already received | `409 LINE_ALREADY_SENT`; the path is void (with approval if required) plus a new line |
| Bill 1,000.00 split equally in 3 | 333.33, 333.33, 333.34; order closes only when all three are paid |
| Merge table 4 (half paid by card) into table 9 | Lines and the card payment move to table 9's order; table 4's order `Merged` |
| Move to a table that already has an open order | `409 TABLE_OCCUPIED`; nothing moved |
| Close with 500.00 cash on a 437.50 bill | Closed; change 62.50 recorded; drawer expects 437.50 in |
| Order opened at 23:50, closed at 00:40, shift still open | `BusinessDate` is the shift's date, not the calendar date of close |
| Menu price raised while the order is open | Existing lines keep their price; new lines use the new one |
| Data at 100×: 400 orders per hour per branch, daily reports | Index `(BranchId, BusinessDate, Status)`; reports read closed orders by business date, not by scanning lines |
| Twice / parallel: "close" pressed on two terminals | Guarded `UPDATE … WHERE "Status" = 'Open'`: one closes and gets the receipt number; the other gets 409 and the closed order |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RecalculateOrder(Tx: TTx, OrderId: string, ServiceBps: bigint, VatBps: bigint) {
  const [Sum] = await Tx.select({ Subtotal: sql<bigint>`COALESCE(SUM(${OrderLines.UnitPriceMinor} * ${OrderLines.Quantity}), 0)`.mapWith(BigInt) })
    .from(OrderLines).where(and(eq(OrderLines.OrderId, OrderId), ne(OrderLines.Status, "Voided")))
  const Service = (Sum.Subtotal * ServiceBps + 5_000n) / 10_000n
  const Tax = ((Sum.Subtotal + Service) * VatBps + 5_000n) / 10_000n
  await Tx.update(Orders).set({ SubtotalMinor: Sum.Subtotal, ServiceMinor: Service, TaxMinor: Tax, TotalMinor: Sum.Subtotal + Service + Tax, Version: sql`${Orders.Version} + 1` })
    .where(eq(Orders.Id, OrderId))
}

export async function MoveLines(TenantId: string, FromId: string, ToId: string, LineIds: string[]) {
  return db.transaction(async (Tx) => {
    const Locked = await Tx.select().from(Orders)
      .where(and(eq(Orders.TenantId, TenantId), inArray(Orders.Id, [FromId, ToId]), eq(Orders.Status, "Open")))
      .orderBy(Orders.Id).for("update")
    if (Locked.length !== 2) throw new AppError("ORDER_NOT_OPEN", 409)
    const Moved = await Tx.update(OrderLines).set({ OrderId: ToId })
      .where(and(eq(OrderLines.OrderId, FromId), inArray(OrderLines.Id, LineIds))).returning({ Id: OrderLines.Id })
    if (Moved.length !== LineIds.length) throw new AppError("LINES_CHANGED", 409)
    for (const Id of [FromId, ToId]) await RecalculateOrder(Tx, Id, 1_200n, 1_400n)
  })
}
```

Rates are shown inline for brevity; in real code they come from the branch's settings snapshot on the order.

## Verify

- [ ] `[M]` A request with a tampered price creates the line at the menu price.
- [ ] `[M]` Totals always equal the sum of non-voided lines plus service and tax.
- [ ] `[S]` Two parallel closes: one receipt, one 409.
- [ ] `[S]` Split 3 ways sums exactly; merge moves payments with lines.
- [ ] `[A]` A terminal offline for 10 minutes syncs its orders with no duplicates.

## Pitfalls

- **Total updated by deltas from the client** → drift and tampering → recompute from lines.
- **Calendar date for reports** → after-midnight sales land on the wrong day → business date from the shift.
- **Deleting lines after sending** → kitchen made food that disappears from reports → void rows.
- **Locking two orders in request order on merge** → deadlocks between terminals → lock by id.

## Related

`domains/restaurants/menu-modifiers.md` · `domains/restaurants/kitchen-tickets.md` · `domains/restaurants/cash-drawer-shifts.md` · `domains/restaurants/receipts.md` · `domains/restaurants/voids-refunds.md` · `backend/data/money.md` · `backend/data/concurrency.md` · `domains/billing/vat-egypt.md`
