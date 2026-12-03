# Online exchanges (size, colour, product swap)

- **Situation:** an online customer wants a different size or colour, or another product, instead of a refund (استبدال): reserve the new size, the courier swaps at the door, the old item must come back first or not, the new item costs more or less, the wanted size sold out, an exchange of an exchange, "we sent the new size and the old one never came back".
- **Skip when:** money back only (`domains/commerce/returns.md`); exchanges at a shop counter (`domains/retail/pos-returns-exchanges.md`); changing an order before it ships (`domains/commerce/order-editing.md`).
- **Decision:** an exchange is a return (the conditional `ReturnedQuantity` update of `returns.md`) plus a replacement order linked by `ExchangeOfReturnId`, created in one transaction that also reserves the replacement stock; a same-product swap is priced at the original line's paid unit share so no money moves, a different product at today's price, and the difference becomes a payment request or a refund through the normal flows; the replacement ships only after the return is received and accepted, unless the owner enables a door swap or ship-first for trusted customers. Pricing rule, ship-first eligibility, window and fees are the owner's; the conditional quantity update, the reservation and one-transaction creation are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Support swaps sizes by hand: return received, then a new order at zero |
| Standard | Customer-requested exchanges, reserved replacement, price differences, out-of-stock fallback |
| Advanced | Courier door swaps in one trip, ship-first with a hold, exchange analytics by size |

## Rules

### Minimum — always, never cut

- `Exchanges (Id, TenantId, OrderId, ReturnId, ReplacementOrderId, Status, DifferenceMinor, CreatedAt)`; `Status` in `Requested`, `Approved`, `ReturnReceived`, `ReplacementShipped`, `Completed`, `Rejected`, `Cancelled`, each move a guarded update.
- The return part uses `domains/commerce/returns.md` unchanged: order of the caller, returnable status, window from `DeliveredAt` in Cairo days, conditional `ReturnedQuantity` update, refund share by `LineRefund`.
- The replacement order has `ExchangeOfReturnId`, its own lines with snapshots, and is created `Pending`; it never ships before the exchange reaches `ReturnReceived` (or the door-swap path).
- Replacement stock is reserved in the same transaction (`domains/inventory/reservations.md`, `OwnerType = 'Exchange'`, TTL default 7 days, extended when the return is in transit); no stock → `409 OUT_OF_STOCK` with the variant, and the customer may choose another variant or a refund.
- Prices come from the server: same product (another variant of the product) at the returned line's paid unit share; a different product at today's price (`domains/commerce/cart-checkout.md` pricing); a client price or difference is ignored.
- Customer and tenant scope as in returns: another customer's order or line → `404 ORDER_NOT_FOUND`; at most 20 items per request; quantity integer 1 to the line's remaining.

### Standard — adds

- `DifferenceMinor = replacement total − return credit`. Positive: a payment link for the difference (`domains/payments-egypt/payment-links.md`) or COD of the difference on the replacement; the replacement is held until paid. Negative: refund through the returns flow at `ReturnReceived`, or store credit when the owner says so (`domains/commerce/store-credit.md`).
- Shipping: a size swap of the same product ships free by default; other exchanges follow the owner's fee table (`domains/commerce/shipping.md`), charged on the replacement order.
- Inspection: the return reaches `ReturnReceived` only when the hub accepts the item (`domains/logistics/reverse-logistics.md`); a rejected item → exchange `Rejected`, reservation released, replacement order cancelled, the customer's item sent back.
- Exchange of an exchange: allowed once by default; the window still counts from the original order's `DeliveredAt`.
- Reservation expiry while the return is lost in transit → the exchange stays `Approved`, the replacement is re-reserved at receipt or the customer is offered a refund.
- Size and reason are recorded per exchange line for "runs small" reports.

### Advanced — adds

- Door swap: one courier job delivers the replacement and picks up the old item (`domains/logistics/carrier-labels.md`), allowed for same-product swaps; the courier's "swap failed" event cancels both legs.
- Ship-first for trusted customers: the replacement ships at approval while the return value is held (card authorisation or the amount added to COD), released when the return is accepted; an unreturned item after N days is charged.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Shirt M bought at 400.00 with 20% off (paid 320.00), swap to L, L now 450.00 | Replacement priced 320.00 (same product, paid share); difference 0; no payment |
| Shirt swapped for trousers at 500.00 | Today's price 500.00; difference 180.00 → payment link; replacement held until paid |
| Swap for a cheaper product at 250.00 | Difference −70.00 refunded at `ReturnReceived` to the original tender or as store credit |
| Size L sold out at request time | `409 OUT_OF_STOCK` naming L; nothing reserved or returned |
| Returned item fails inspection (worn, tags removed) | Exchange `Rejected`; reservation released; replacement order cancelled; refund none |
| Second exchange of the replacement on day 13 of a 14-day window | Allowed once; window from the first order's delivery |
| Customer submits the same exchange twice | Idempotency key returns the first; the conditional `ReturnedQuantity` update stops a second exchange of the same unit |
| Order or line id of another customer or tenant | `404 ORDER_NOT_FOUND`, nothing reserved |
| Old orders without per-line paid amounts | Same-product price falls back to the line's `UnitPriceMinor` minus its allocated order discount, as returns do |
| Data at 100×: 3,000 exchanges a day in season | Exchanges by `(TenantId, OrderId)` and partial index `(TenantId, Status) WHERE "Status" IN ('Approved', 'ReturnReceived')`; reservations expire through the shared job in batches |
| Twice / parallel: two exchanges for the last unit of size L | The guarded reservation update lets one through; the other gets `409 OUT_OF_STOCK` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function CreateExchange(TenantId: string, CustomerId: string, OrderId: string, Items: { OrderLineId: string; Quantity: number; ReplacementProductId: string }[], Now: Date) {
  if (Items.length === 0 || Items.length > 20) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Items", Code: "too_big", Params: { Max: 20 } }])
  if (new Set(Items.map((I) => I.OrderLineId)).size !== Items.length) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Items", Code: "duplicate_line" }])
  return db.transaction(async (Tx) => {
    const Ret = await RequestReturnInTx(Tx, TenantId, CustomerId, OrderId, Items, "Exchange", Now)
    const [Order] = await Tx.insert(Orders).values({ TenantId, CustomerId, Type: "Online", Channel: "Online", Status: "Pending", SubtotalMinor: 0n, DiscountMinor: 0n, TaxMinor: 0n, ShippingMinor: 0n, TotalMinor: 0n, PaidMinor: 0n, CodAmountMinor: 0n, ChangeMinor: 0n, PricesIncludeVat: true, Version: 1, CreatedAt: Now, ExchangeOfReturnId: Ret.ReturnId })
      .returning({ Id: Orders.Id })
    let Replacement = 0n
    for (const Line of Ret.Lines) {
      const Item = Items.find((I) => I.OrderLineId === Line.OrderLineId)!
      const SameProduct = await IsSameParentProduct(Tx, TenantId, Line.ProductId, Item.ReplacementProductId)
      const Price = SameProduct ? Line.RefundMinor : (await ResolveOnlinePrice(Tx, TenantId, Item.ReplacementProductId, Now)) * BigInt(Item.Quantity)
      await Reserve(Tx, { TenantId, BranchId: Ret.WarehouseId, ProductId: Item.ReplacementProductId, Quantity: Item.Quantity, OwnerType: "Exchange", OwnerId: Order.Id, Ttl: 7 * 86_400_000, Now })
      await AddReplacementLine(Tx, TenantId, Order.Id, Item.ReplacementProductId, Item.Quantity, Price)
      Replacement += Price
    }
    const Difference = Replacement - Ret.RefundMinor
    const [Ex] = await Tx.insert(Exchanges).values({ TenantId, OrderId, ReturnId: Ret.ReturnId, ReplacementOrderId: Order.Id, Status: "Requested", DifferenceMinor: Difference }).returning()
    if (Difference > 0n) await Enqueue(Tx, TenantId, "Payments.CreateLink", { ExchangeId: Ex.Id, AmountMinor: String(Difference) }, `ExchangeLink:${Ex.Id}`)
    return Ex
  })
}
```

One replacement per returned line: a line listed twice is a `400` (two units of M swapped to L and XL are two requests). `RequestReturnInTx` is the body of `RequestReturn` from `domains/commerce/returns.md` run in the caller's transaction (lock, status, window, conditional updates, refund shares); `AddReplacementLine` writes the line snapshot and re-sums the replacement order with tax per line. Any thrown error (sold out, quantity exceeded) rolls back the return, the reservation and the replacement together.

Other stacks: any ORM, as long as the return, the reservation and the replacement order commit or fail together.

## Verify

- [ ] `[M]` A sold-out replacement leaves the original line's `ReturnedQuantity` unchanged.
- [ ] `[M]` A same-product swap creates no payment and no refund.
- [ ] `[S]` The replacement cannot ship before the return is received and accepted.
- [ ] `[S]` A rejected return releases the reservation and cancels the replacement once.
- [ ] `[A]` A failed door swap cancels both legs and returns stock.

## Pitfalls

- **Replacement priced at today's price for a size swap** → customers charged extra for a different size → paid share of the original line.
- **No reservation for the new size** → it sells out while the old item is in transit → reserve at creation.
- **Shipping the replacement on request** → item lost both ways → ship after receipt unless the owner opted in.
- **Exchange recorded as a refund plus an unrelated order** → reports double-count sales and refunds → linked `ExchangeOfReturnId`.

## Related

`domains/commerce/returns.md` · `domains/inventory/reservations.md` · `domains/commerce/order-editing.md` · `domains/logistics/reverse-logistics.md` · `domains/payments-egypt/payment-links.md` · `domains/commerce/store-credit.md` · `domains/retail/pos-returns-exchanges.md`
