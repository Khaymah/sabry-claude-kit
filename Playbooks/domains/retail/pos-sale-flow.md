# Retail POS sale flow

- **Situation:** a shop, supermarket, pharmacy or clothes-store cashier (كاشير): scan barcodes, multiply quantity, weighed items, attach a customer, take cash, card, wallet, InstaPay or "على الحساب", split tenders, give change, park a basket (علّق الفاتورة) and resume it, print the receipt, "the card was charged but the POS froze", "the cashier sold it but stock didn't move".
- **Skip when:** restaurant table service (`domains/restaurants/pos-orders.md`); online checkout with a cart (`domains/commerce/cart-checkout.md`).
- **Decision:** a retail sale is the restaurant POS `Orders` / `OrderLines` / `Payments` design with `Type = 'Retail'` and no table: each scan is priced on the server from the branch price in force (VAT-inclusive shelf price, tax extracted per line with the rate from the dated `TaxRates` row), the basket stays `Open` while tenders are added, and close is one transaction that locks the order, requires approved tenders to cover the total, writes one `Sale` movement per product through `MoveStock`, the net cash through `PostCash`, then takes the receipt number last. Tender list, rounding and codes the owner states or the project already uses win; server pricing, tenant and branch scope, and one-transaction close are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One shop, one till, cash and card slips |
| Standard | Several tills and branches, split tenders, parked baskets, integrated card terminal, customers on account |
| Advanced | Hundreds of tills, offline tills (`domains/restaurants/offline-pos.md`), e-receipts (`domains/accounting/e-receipt-egypt.md`) |

## Rules

### Minimum — always, never cut

- Retail lines add to the `pos-orders.md` columns: `ProductId`, `Barcode`, `Quantity` (integer in the stock unit: pieces or grams), `UnitFactor` (1 for pieces, 1000 for a price per kg sold in grams), `ListPriceMinor`, `UnitPriceMinor`, `GrossMinor`, `DiscountMinor`, `VatBps`, `TaxMinor`, `PriceSource`, `PriceOverrideId`.
- A scan sends `Barcode` and an optional quantity only. The server resolves `ProductBarcodes (TenantId, Barcode)` (unique; a pack barcode carries `PackQuantity`), the price via `ResolvePrice` (`domains/retail/branch-pricing.md`) and the VAT rate via the product's `TaxCode`; any price in the body is ignored.
- `GrossMinor = round_half_up(UnitPriceMinor × Quantity ÷ UnitFactor)` and `TaxMinor = VatInclusive(GrossMinor - DiscountMinor, VatBps)` are computed once per line change and stored (`domains/billing/vat-egypt.md`); order totals are re-summed from active lines in the same transaction, never patched by deltas.
- Shelf prices include VAT (Egyptian consumer rules require the displayed price to include taxes: confirm with the owner's lawyer); `Orders.PricesIncludeVat = true` and the totals check is `"TotalMinor" = "SubtotalMinor" - "DiscountMinor" + CASE WHEN "PricesIncludeVat" THEN 0 ELSE "TaxMinor" END`.
- Every read and write filters `TenantId` and the till's `BranchId` from the device session (`backend/auth/scoped-access.md`); an order id of another branch or tenant is `404 ORDER_NOT_FOUND`.
- Input bounds at the edge: piece quantity integer 1–9,999, grams 1–50,000, at most 500 lines per basket, barcode 8–14 digits → else `400 VALIDATION_FAILED` with `Details`.
- Close locks the order row (`FOR UPDATE`, `Status = 'Open'`) before summing tenders; a second close gets `409 ORDER_NOT_OPEN`; uncovered total → `409 PAYMENT_INCOMPLETE` with `RemainingMinor`.

### Standard — adds

- Tenders are `Payments` rows (`Cash`, `Card`, `Wallet`, `InstaPay`, `GiftCard`, `OnAccount`); a non-cash tender may not exceed the remaining due; only cash may exceed it, and change = approved tenders − total, stored as `ChangeMinor` on the order. One cash convention: `PostCash(…, "Sale", tendered cash − change)`.
- Integrated card terminal: insert the payment `Pending` with a `TerminalRequestId` before sending to the terminal; on a crash or timeout ask the terminal by that id. Never send a second charge for the same request; a standalone terminal's approval code is typed into `Reference`.
- `OnAccount` goes through the customer ledger in the same transaction (`domains/retail/customer-credit-ledger.md`); `GiftCard` captures a hold (`domains/commerce/gift-cards.md`).
- Stock moves at close, not at scan: lines merged per product, sorted by `ProductId`, one `MoveStock(Delta = −Qty, Reason = 'Sale', ReferenceType = 'PosOrder', ReferenceId = OrderId)` each, so a retried close inserts nothing twice (`domains/inventory/stock-ledger.md`).
- A till never refuses goods already in the customer's hand only because book stock says zero when the tenant enabled `AllowNegative` for POS (the owner's choice, recommended for retail, with the floor and `CHECK` of `domains/inventory/negative-stock-policy.md`); the negative row is flagged for a count. Without it, close returns `409 OUT_OF_STOCK` naming the products and the basket stays open.
- Park: `Open → Suspended` with the order `Version`; resume on any till of the same branch on the same business date by a guarded `Suspended → Open`. A job voids baskets still suspended after the business date; stock never moved for them.
- Receipt number from `NextNumber(Tx, TenantId, "Receipt:" + BranchCode, Year)` taken last in the close transaction (`backend/data/ids-and-numbers.md`); the e-receipt upload is an `Outbox` job keyed `EReceipt:<OrderId>`.

### Advanced — adds

- Offline tills follow `domains/restaurants/offline-pos.md`: device UUIDv7 ids, per-device receipt blocks, price from the cached version accepted and flagged.
- Live basket mirror on a customer display from committed changes only.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Unknown barcode | `404 BARCODE_NOT_FOUND`, no line; the cashier searches by name (`NameKeyV2`), never types a free price without `Pos.PriceOverride` |
| Carton barcode with `PackQuantity` 12 scanned once | One line `Quantity` 12 at the per-piece price (or the carton price row if the branch has one) |
| Same item scanned 5 times | One line with `Quantity` 5 when price and override are equal; weighed labels stay separate lines |
| Branch price changes at 10:00, basket opened 09:58 | Lines scanned before 10:00 keep their price; lines scanned after use the new one; close never reprices |
| Cash 200.00 on 187.50 | `ChangeMinor` 1250; cash movement `Sale +18750`; `PaidMinor` 18750 |
| 100.00 cash then a card of 87.50 is declined | Order stays `Open` with the cash payment; the cashier takes another tender or voids the cash payment (row `Voided`, cash handed back, no drawer row because cash posts only at close), never closes short |
| Terminal approved the card, the POS crashed before saving | Payment row is `Pending` with `TerminalRequestId`; on restart the till queries the terminal and marks it `Approved`; no second charge |
| Two tills press "Pay" on one resumed basket | The order row lock serialises them: one closes and gets the receipt number, the other gets `409 ORDER_NOT_OPEN` |
| Book stock 0 for a scanned item | `AllowNegative` tenant: sale closes, stock row −1 flagged for a count; otherwise `409 OUT_OF_STOCK` with the product, basket kept |
| Cashier of branch A posts a branch B order id or a forged `UnitPriceMinor` | `404 ORDER_NOT_FOUND`; the forged price is ignored |
| Quantity `0`, `-1`, `1.5` pieces or 600 lines | `400 VALIDATION_FAILED` with each failing field in `Details` |
| Data at 100×: 300 branches, 600 baskets/hour each in Ramadan, 40 lines per basket | One indexed lookup per scan (`ProductBarcodes` unique, price index); close sums lines once and writes ≤ 40 movements in `ProductId` order in under 200 ms; reports read `(BranchId, BusinessDate, Status)` |
| Twice / parallel: the till retries close after a timeout | Same `Idempotency-Key` returns the closed order; movements and the cash row are unique per reference, so nothing doubles |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function LineAmounts(UnitPriceMinor: bigint, Quantity: number, UnitFactor: number, DiscountMinor: bigint, VatBps: bigint) {
  const F = BigInt(UnitFactor)
  const GrossMinor = (UnitPriceMinor * BigInt(Quantity) * 2n + F) / (2n * F)
  return { GrossMinor, TaxMinor: VatInclusive(GrossMinor - DiscountMinor, VatBps).VatMinor }
}

export async function CloseSale(Ctx: TPosCtx, OrderId: string, BranchCode: string) {
  return db.transaction(async (Tx) => {
    const Scope = and(eq(Orders.TenantId, Ctx.TenantId), eq(Orders.BranchId, Ctx.BranchId), eq(Orders.Id, OrderId))
    const [Order] = await Tx.select().from(Orders).where(Scope).for("update")
    if (!Order) throw new AppError("ORDER_NOT_FOUND", 404)
    if (Order.Status !== "Open") throw new AppError("ORDER_NOT_OPEN", 409, { Status: Order.Status })
    const Tenders = await Tx.select({ Tender: Payments.Tender, AmountMinor: Payments.AmountMinor }).from(Payments)
      .where(and(eq(Payments.TenantId, Ctx.TenantId), eq(Payments.OrderId, OrderId), eq(Payments.Status, "Approved")))
    const Paid = Tenders.reduce((S, P) => S + P.AmountMinor, 0n)
    if (Paid < Order.TotalMinor) throw new AppError("PAYMENT_INCOMPLETE", 409, { RemainingMinor: String(Order.TotalMinor - Paid) })
    const Cash = Tenders.filter((P) => P.Tender === "Cash").reduce((S, P) => S + P.AmountMinor, 0n)
    const Change = Paid - Order.TotalMinor
    if (Change > Cash) throw new AppError("NON_CASH_OVERPAYMENT", 409)
    const Lines = await Tx.select({ ProductId: OrderLines.ProductId, Qty: sql<number>`SUM(${OrderLines.Quantity})`.mapWith(Number) })
      .from(OrderLines).where(and(eq(OrderLines.TenantId, Ctx.TenantId), eq(OrderLines.OrderId, OrderId), eq(OrderLines.Status, "Active")))
      .groupBy(OrderLines.ProductId).orderBy(OrderLines.ProductId)
    for (const L of Lines) {
      await MoveStock(Tx, { TenantId: Ctx.TenantId, BranchId: Ctx.BranchId, ProductId: L.ProductId, Delta: -L.Qty, Reason: "Sale", ReferenceType: "PosOrder", ReferenceId: OrderId, UserId: Ctx.UserId })
    }
    if (Cash - Change > 0n) await PostCash(Tx, Ctx.TenantId, Ctx.DrawerId, "Sale", Cash - Change, { Type: "PosOrder", Id: OrderId }, Ctx.UserId)
    const Seq = await NextNumber(Tx, Ctx.TenantId, `Receipt:${BranchCode}`, Number(Order.BusinessDate!.slice(0, 4)))
    const [Closed] = await Tx.update(Orders)
      .set({ Status: "Closed", PaidMinor: Order.TotalMinor, ChangeMinor: Change, ReceiptNo: `${BranchCode}-${String(Seq).padStart(7, "0")}`, ClosedAt: sql`now()` })
      .where(and(Scope, eq(Orders.Status, "Open"))).returning()
    await Enqueue(Tx, Ctx.TenantId, "Pos.EReceipt", { OrderId }, `EReceipt:${OrderId}`)
    return Closed
  })
}
```

`MoveStock` throws `OUT_OF_STOCK` for a tenant without `AllowNegative`, which rolls back the whole close. The route wraps `CloseSale` with the idempotency middleware (`backend/reliability/idempotency.md`).

Other stacks: the same close in any ORM if the order lock comes before the tender sum and every write shares one transaction.

## Verify

- [ ] `[M]` A forged price or total in a scan or close request changes nothing.
- [ ] `[M]` Two parallel closes of one basket: one receipt number, one set of movements, one `409`.
- [ ] `[M]` 1.235 kg at 89.90/kg stores `GrossMinor` 11103 and inclusive VAT 1364 at 1400 bps.
- [ ] `[S]` A crash between terminal approval and save never produces a second card charge.
- [ ] `[S]` `SUM(Delta)` of `PosOrder` movements per day equals the closed lines' quantities.
- [ ] `[A]` An offline till's sales sync with no duplicate orders and receipt numbers from its block.

## Pitfalls

- **Stock decremented at scan** → abandoned baskets drain stock → move at close.
- **Tender sum read before locking the order** → a payment voided in parallel slips through → lock first.
- **`price * weight` in JS numbers** → off-by-a-piaster receipts → bigint with one half-up step.
- **Receipt number taken at basket open** → gaps from abandoned baskets → take it last in close.

## Related

`domains/restaurants/pos-orders.md` · `domains/restaurants/cash-drawer-shifts.md` · `domains/restaurants/receipts.md` · `domains/inventory/stock-ledger.md` · `domains/retail/branch-pricing.md` · `domains/retail/weighted-barcode-items.md` · `domains/billing/vat-egypt.md` · `backend/reliability/idempotency.md`
