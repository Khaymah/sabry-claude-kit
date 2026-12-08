# Payment and price tampering

- **Situation:** "someone paid 1 EGP for a 5,000 EGP order", prices or shipping fees edited in the request or in a patched mobile app, a cheaper option id swapped in, `?success=true` on the return URL, a callback from a cheap order replayed for an expensive one, switching to cash on delivery after a card-only discount, negative tips, a pentest of the checkout.
- **Skip when:** there is no checkout or payment. Gateway callback verification and the paid transition: `domains/payments-egypt/gateway-checkout.md`; cart repricing and `PRICE_CHANGED`: `domains/commerce/cart-checkout.md`; discount abuse: `security/promo-coupon-abuse.md`.
- **Decision:** the client sends only choices (product and option ids, quantities, address id, payment method, coupon code, an expected total for comparison); every price, option price, fee, discount, tax and total is recomputed on the server from stored data inside the place-order transaction; each payment attempt is bound at creation to one order, amount, currency and mode; and only a verified server-side confirmation whose attempt, amount, currency and mode all match changes payment state. Codes are defaults when the project has none; server-side pricing and the binding check stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any checkout: no client prices, server totals, bound attempts, callback matching |
| Standard | Production: method-dependent pricing recomputed, bounded user-chosen amounts, mismatch events and alerts |
| Advanced | Several gateways, marketplaces, installments: settlement matching, per-tender verification, anomaly review |

## Rules

### Minimum — always, never cut

- Cart, order and pay schemas contain no unit price, line total, fee, discount, tax, commission or total field; such fields are stripped (or `400` in `.strict()` projects) (`security/mass-assignment.md`). `ExpectedTotalMinor` is read only to compare and answer `409 PRICE_CHANGED`.
- Prices come from the product, variant and option rows loaded through the tenant; each option id must belong to the chosen product (`domains/restaurants/menu-modifiers.md`, `domains/commerce/product-variants-skus.md`), otherwise `404`.
- Shipping fee comes from the zone table for the stored address's governorate (`domains/logistics/zones-pricing.md`), never from the request.
- Currency is the store's or the cart's stored currency; a `Currency` parameter never changes an amount (`backend/data/money.md`).
- The payment attempt stores `AmountMinor`, `Currency`, `Mode` (test or live) and a unique `MerchantOrderId`; the gateway order is created from those stored values.
- A confirmation marks paid only when its attempt is found through the tenant of the connection that sent it, and amount, currency and mode equal the attempt's; anything else is stored, flagged and never paid (`domains/payments-egypt/gateway-checkout.md`).
- Return-URL parameters (`?success=true`, `?id=`) never change state; the page reads our order status.

### Standard — adds

- Pricing that depends on the payment method (card-only discount, COD fee, installment fee) is recomputed whenever the method changes, and the old attempt is abandoned; a changed total creates a new attempt.
- User-chosen amounts (tip, donation, top-up, "pay what you want", partial payment) are integers in minor units within `SystemSettings` bounds (default tip 0 to 1,000 EGP); installment counts come from the plan's allowed list.
- Mixed tenders (gift card + card, wallet + card): the sum of verified tenders equals the order total; each tender is confirmed by its own source before the order is paid.
- `Payment.AmountMismatch` and `Payment.ModeMismatch` are security events with alerts (`security/security-events.md`).
- Refunds go only to the original tenders, never above what each tender paid (`domains/billing/refunds.md`).

### Advanced — adds

- Daily settlement matching per gateway; any captured amount that differs from the attempt opens a ticket (`domains/fintech/reconciliation.md`).
- Orders whose paid amount, method or address changed after payment go to review before fulfilment.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Order body with `UnitPriceMinor: 100` and `TotalMinor: 100` on a 500,000 piastre cart | Fields stripped; the attempt is created for 500,000 piastres |
| Option id of a cheaper option that belongs to another product | `404 OPTION_NOT_FOUND`; nothing created |
| Body with `ShippingFeeMinor: 0` | Stripped; the fee comes from the governorate's zone row |
| `Currency: "USD"` sent for an EGP store | Ignored; the order is in EGP at the stored prices |
| Callback for the paid 50 EGP attempt of order A presented for order B | Callbacks resolve by `MerchantOrderId`, which names A's attempt only; B stays unpaid |
| Verified callback with amount 1.00 EGP for an attempt of 5,000 EGP | Not paid; `PaymentMismatch` stored, event and alert |
| Card-only 10% discount, then the method is switched to COD | Totals recomputed without the discount; `409 PRICE_CHANGED` with the new total; new attempt if the customer confirms |
| Tip of `-500` or `99999999999` | `400 VALIDATION_FAILED` on `TipMinor` with the bounds in `Details` |
| Cross-tenant: a callback on tenant B's gateway connection naming tenant A's `MerchantOrderId` | Attempt looked up under B's tenant: not found; logged; A's order untouched |
| Patched mobile app shows 1 EGP and sends that as expected total | `409 PRICE_CHANGED` with the real total; the gateway is never asked for 1 EGP |
| Data at 100×: 1,000 checkouts a second with 50 lines each | Pricing runs three batched queries (`inArray` on products, options, zone) whatever the line count; no per-line query |
| An admin raises a price while the customer places the order | The order transaction reads the current price; a mismatch with the expected total is `409 PRICE_CHANGED`, nothing created |
| Twice / parallel: place-order double-clicked, or replayed 20 times with one `Idempotency-Key` | One order and one payment attempt; the other requests get the first response (`backend/reliability/idempotency.md`); each attempt's unique `MerchantOrderId` stops a second gateway order |

## Example — Standard, Bun + Hono + Drizzle

```ts
const MinorAmount = z.string().regex(/^\d{1,15}$/).transform((V) => BigInt(V))

const PlaceOrderInput = z.object({
  Lines: z.array(z.object({ ProductId: z.uuid(), OptionIds: z.array(z.uuid()).max(10), Quantity: z.int().min(1).max(999) })).min(1).max(200),
  AddressId: z.uuid(),
  Method: z.enum(["Card", "Cod", "Wallet"]),
  TipMinor: MinorAmount.pipe(z.bigint().max(100_000n)).default(0n),
  ExpectedTotalMinor: MinorAmount,
})

export async function PriceOrder(Tx: TTx, TenantId: string, CustomerId: string, Input: z.infer<typeof PlaceOrderInput>) {
  const ProductIds = [...new Set(Input.Lines.map((L) => L.ProductId))]
  const OptionIds = [...new Set(Input.Lines.flatMap((L) => L.OptionIds))]
  const Products = new Map((await Tx.select({ Id: ProductsT.Id, PriceMinor: ProductsT.PriceMinor }).from(ProductsT)
    .where(and(eq(ProductsT.TenantId, TenantId), inArray(ProductsT.Id, ProductIds), eq(ProductsT.IsActive, true)))).map((P) => [P.Id, P]))
  const Options = new Map((OptionIds.length ? await Tx.select({ Id: ProductOptions.Id, ProductId: ProductOptions.ProductId, PriceMinor: ProductOptions.PriceMinor })
    .from(ProductOptions).where(and(eq(ProductOptions.TenantId, TenantId), inArray(ProductOptions.Id, OptionIds))) : []).map((O) => [O.Id, O]))
  let Subtotal = 0n
  for (const L of Input.Lines) {
    const Product = Products.get(L.ProductId)
    if (!Product) throw new AppError("PRODUCT_NOT_FOUND", 404, { ProductId: L.ProductId })
    let Unit = Product.PriceMinor
    for (const Id of L.OptionIds) {
      const Option = Options.get(Id)
      if (!Option || Option.ProductId !== L.ProductId) throw new AppError("OPTION_NOT_FOUND", 404, { OptionId: Id })
      Unit += Option.PriceMinor
    }
    Subtotal += Unit * BigInt(L.Quantity)
  }
  const Shipping = await ShippingFeeFor(Tx, TenantId, CustomerId, Input.AddressId)
  const Totals = ApplyDiscountsAndTax(TenantId, Subtotal, Shipping, Input.Method)
  const Total = Totals.TotalMinor + Input.TipMinor
  if (Total !== Input.ExpectedTotalMinor) throw new AppError("PRICE_CHANGED", 409, { TotalMinor: Total.toString() })
  return { ...Totals, TipMinor: Input.TipMinor, TotalMinor: Total }
}
```

`ProductsT` is the products table. Amounts travel as digit strings in minor units and become `bigint` in the schema (`backend/data/money.md`); `ShippingFeeFor` loads the address by `(TenantId, CustomerId, Id)` and reads the zone fee. `PriceOrder` is the pricing step that `PlaceOrder` (`domains/commerce/cart-checkout.md`) runs inside its transaction. `ApplyDiscountsAndTax` stands for the project's pricing pipeline (`EvaluateItemPromotions` and the tax step of `domains/commerce/promotions-pricing-rules.md`), given the payment method so method-dependent rules apply. The schema was run on Zod 4.6: a missing tip defaults to `0n`, `"-500"` and a JSON number are rejected, `"99999999999"` is `too_big`. The attempt is created after commit from the stored order total (`domains/payments-egypt/gateway-checkout.md`).

Other stacks: the same server-side pricing in any framework; Stripe Checkout with Price IDs already prices on Stripe, so only map ids and never pass `unit_amount` from the client.

## Verify

- [ ] `[M]` Client input schemas (cart, order, pay) contain no price, fee, discount or total field other than `ExpectedTotalMinor` and bounded user-chosen amounts.
- [ ] `[M]` An order posted with a fake low price is charged the real total in the gateway sandbox.
- [ ] `[M]` A callback with a lower amount leaves the order unpaid and raises an alert.
- [ ] `[S]` Switching from card to COD after a card-only discount returns 409 with the higher total.
- [ ] `[S]` A tip outside the bounds returns 400.
- [ ] `[A]` A settlement line with a different captured amount opens a ticket.

## Pitfalls

- **Sending the cart total from the frontend to "save a query"** → the attacker sets it → recompute on the server.
- **Looking up the option by id without its product** → a cheap option from another product → check `Option.ProductId`.
- **Marking paid on the redirect** → `?success=true` is free → verified server-side confirmation only.

## Related

`domains/payments-egypt/gateway-checkout.md` · `domains/commerce/cart-checkout.md` · `security/mass-assignment.md` · `security/promo-coupon-abuse.md` · `security/business-logic-abuse.md` · `backend/data/money.md` · `domains/billing/refunds.md`
