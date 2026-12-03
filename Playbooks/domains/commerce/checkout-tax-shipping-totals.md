# Checkout totals: discounts, shipping and VAT

- **Situation:** "how is the order total calculated", VAT 14% on discounted prices, prices shown including VAT ("الاسعار شاملة الضريبة"), shipping fee by governorate plus a COD fee, free shipping above an amount, VAT on shipping, gift card or store credit on the same order, "the invoice is off by one piastre", "the app total differs from the server".
- **Skip when:** the parts are the problem: cart locking, repricing and idempotency are `domains/commerce/cart-checkout.md`; which offer wins is `domains/commerce/promotions-pricing-rules.md`; zone tables and couriers are `domains/commerce/shipping.md`; VAT formulas, rates and invoice immutability are `domains/billing/vat-egypt.md`. This file is only the order in which they combine.
- **Decision:** one pure server function computes totals in a fixed order: line gross → item discounts → order discount (clamped, allocated to lines by amount, remainder on the last line) → shipping (zone fee from the subtotal after discount, plus COD fee) → VAT per line and on shipping at their dated rates, rounded half-up once per line → total; gift cards, store credit and wallets are tenders applied after the total and never reduce the VAT base. The order stores every component and whether prices include VAT, with a `CHECK` that they add up. The owner's or accountant's rounding, basis and shipping-VAT rules win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Not VAT-registered, one flat fee, no order-level discounts |
| Standard | VAT-registered shop, coupons or order offers, governorate fees, COD fee, gift cards |
| Advanced | Mixed VAT rates (exempt items), several shipments with their own fees, more than one currency |

## Rules

### Minimum — always, never cut

- One function, one order of steps, named in code; the cart preview, checkout and order editing all call it (`domains/commerce/order-editing.md`). The client's totals are display only; checkout compares with `ExpectedTotalMinor` and returns `409 PRICE_CHANGED` on a difference.
- Integers in minor units and basis points end to end (`backend/data/money.md`); a discount never exceeds what it discounts; no total below zero.
- Rates come from the dated `TaxRates` rows in force at the order's tax date (`domains/billing/vat-egypt.md`); 14% (`1400`) at the time of writing, confirmed by the owner's accountant, never a constant in code.
- The order and each line store the computed parts; nothing is recomputed after placement.

### Standard — adds

- Order: `SubtotalMinor` (Σ line gross), `DiscountMinor` (Σ line discounts), `ShippingMinor = ZoneFeeMinor + CodFeeMinor`, `TaxMinor` (Σ line VAT + shipping VAT), `TotalMinor`, `PricesIncludeVat`, with `CHECK ("TotalMinor" = "SubtotalMinor" - "DiscountMinor" + "ShippingMinor" + CASE WHEN "PricesIncludeVat" THEN 0 ELSE "TaxMinor" END)` and `CHECK ("ShippingMinor" = "ZoneFeeMinor" + "CodFeeMinor")`.
- Inclusive prices (usual for B2C shelf prices in Egypt): VAT is extracted per line from the discounted gross, `Vat = round(G × r ÷ (10000 + r))`; exclusive: `Vat = round(N × r ÷ 10000)`. The flag is a tenant setting snapshotted on the order.
- Order-level discounts are allocated to lines before VAT, in proportion to each line's amount after item discounts, remainder on the last line with an amount, so VAT and partial refunds use the real per-line base (`domains/commerce/returns.md`).
- Free-shipping threshold compares the subtotal after discounts, in the same basis the customer sees, with `>=` (`domains/commerce/shipping.md`).
- COD fee is a tenant setting applied only when the payment method is COD; switching from COD to card at checkout recomputes and may return `409 PRICE_CHANGED`.
- Shipping and COD fees carry VAT at the dated rate the accountant names (row code `Shipping`); `0` with an exemption reason is a row, not a missing value.
- Tenders after the total: `AmountDueMinor = TotalMinor − gift card − store credit − wallet`, each a hold placed in the same transaction (`domains/commerce/gift-cards.md`, `domains/commerce/store-credit.md`); `CodAmountMinor = AmountDueMinor` for COD orders.
- Each line stores `UnitPriceMinor`, `Quantity`, `DiscountMinor`, `VatRateBps`, `TaxMinor`; the sum of line `TaxMinor` plus `ShippingTaxMinor` equals the order `TaxMinor`.

### Advanced — adds

- Per-shipment fees for split orders are allocated from the one charged `ShippingMinor`, never charged again (`domains/commerce/split-shipments-fulfilment.md`).
- Multi-currency orders compute everything in the order's currency from that currency's price list, never by converting a computed EGP total (`domains/commerce/multi-store-multi-currency.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Inclusive line 100.00 EGP, 14% | VAT 12.28, line total stays 100.00, order `TotalMinor` 10000 |
| Exclusive: 3 × 10.00, a 0% line fully discounted, 2 × 200.00, order coupon 10.00, fee 60.00 + COD 15.00 | Coupon shares 0.69 and 9.31, VAT 4.10 + 54.70 + 10.50 on shipping, total 564.30 (the example's test) |
| Coupon 300 EGP on a 200 EGP cart | Discount clamped to 200; shipping still charged; total = shipping + its VAT |
| Coupon drops the cart below the free-shipping threshold | Zone fee applies; the preview showed it before the customer placed the order |
| Gift card 500 EGP on a 400 EGP order | 400 held from the card, `AmountDueMinor = 0`, VAT unchanged, order paid without the gateway |
| Owner wants COD amounts in whole pounds | Round shelf prices in the catalog; the computed total is never rounded again (a hidden rounding line breaks VAT and the `CHECK`) |
| VAT rate row changes at midnight Cairo during checkout | The rate is taken at place-order `Now`; a total differing from the preview → `409 PRICE_CHANGED` |
| Client posts `TaxMinor`, `ShippingMinor` or `TotalMinor`, or another tenant's coupon code or zone | Amounts ignored and recomputed; a coupon code of another tenant is `404 COUPON_NOT_FOUND` like an unknown one (`domains/billing/coupons.md`); a governorate with no zone row of this tenant is `409 SHIPPING_UNAVAILABLE` (`domains/commerce/shipping.md`), never a zero fee |
| Data at 100× (200-line cart, 200 checkouts/s) | One pass over lines in memory, rates and zones from a per-tenant cache (60 s, keyed by version); no query per line; under 5 ms per call |
| Twice / parallel: preview and place-order computed at the same instant | Same inputs, same pure function, same result; place-order's own computation is the one stored |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TLineIn = { UnitPriceMinor: bigint; Quantity: number; ItemDiscountMinor: bigint; VatRateBps: bigint }
type TTotalsIn = { Lines: TLineIn[]; OrderDiscountMinor: bigint; ZoneFeeMinor: bigint; FreeShippingFromMinor: bigint | null; CodFeeMinor: bigint; ShippingVatBps: bigint; PricesIncludeVat: boolean }

export const Vat = (Amount: bigint, Bps: bigint, Inclusive: boolean) =>
  Inclusive ? (Amount * Bps + (10_000n + Bps) / 2n) / (10_000n + Bps) : (Amount * Bps + 5_000n) / 10_000n

export function ComputeTotals(I: TTotalsIn) {
  const Gross = I.Lines.map((L) => L.UnitPriceMinor * BigInt(L.Quantity))
  const AfterItem = I.Lines.map((L, K) => Gross[K] - (L.ItemDiscountMinor > Gross[K] ? Gross[K] : L.ItemDiscountMinor))
  const Base = AfterItem.reduce((S, A) => S + A, 0n)
  const OrderDiscount = I.OrderDiscountMinor > Base ? Base : I.OrderDiscountMinor
  let Given = 0n
  const Last = AfterItem.findLastIndex((A) => A > 0n)
  const Lines = I.Lines.map((L, K) => {
    const Share = Base === 0n ? 0n : K === Last ? OrderDiscount - Given : (OrderDiscount * AfterItem[K]) / Base
    Given += Share
    const DiscountMinor = Gross[K] - AfterItem[K] + Share
    const Taxable = Gross[K] - DiscountMinor
    return { ...L, DiscountMinor, TaxMinor: Vat(Taxable, L.VatRateBps, I.PricesIncludeVat) }
  })
  const SubtotalMinor = Gross.reduce((S, G) => S + G, 0n)
  const DiscountMinor = Lines.reduce((S, L) => S + L.DiscountMinor, 0n)
  const ZoneFee = I.FreeShippingFromMinor !== null && SubtotalMinor - DiscountMinor >= I.FreeShippingFromMinor ? 0n : I.ZoneFeeMinor
  const ShippingMinor = ZoneFee + I.CodFeeMinor
  const ShippingTaxMinor = Vat(ShippingMinor, I.ShippingVatBps, I.PricesIncludeVat)
  const TaxMinor = Lines.reduce((S, L) => S + L.TaxMinor, 0n) + ShippingTaxMinor
  const TotalMinor = SubtotalMinor - DiscountMinor + ShippingMinor + (I.PricesIncludeVat ? 0n : TaxMinor)
  return { Lines, SubtotalMinor, DiscountMinor, ZoneFeeMinor: ZoneFee, CodFeeMinor: I.CodFeeMinor, ShippingMinor, ShippingTaxMinor, TaxMinor, TotalMinor }
}
```

Pure and deterministic: the unit-test target for every row above. The caller loads prices, rates, zone and COD fee (tenant-filtered) and stores the result in the place-order transaction. `findLastIndex` needs ES2023 (Bun has it).

Other stacks: the same function in any language with integer or decimal types; never spread the steps across controllers.

## Verify

- [ ] `[M]` For random carts, `TotalMinor` satisfies the stored `CHECK` in both VAT modes.
- [ ] `[M]` A forged `TotalMinor` in the request changes nothing.
- [ ] `[S]` Allocated order-discount shares sum exactly to the clamped discount.
- [ ] `[S]` A gift card covering the total leaves `TaxMinor` unchanged and `AmountDueMinor = 0`.
- [ ] `[A]` A split order's shipment fees sum to the order's `ShippingMinor`.

## Pitfalls

- **VAT on the order total, then discount** → VAT charged on money never received → discount first, VAT per line.
- **Gift card treated as a discount** → VAT base reduced, tax under-declared → tender after the total.
- **Rounding the total again after summing lines** → one-piastre mismatches with the invoice → round once per line.
- **Steps in a different order on the app and the server** → "the app said 563" → one shared function, server wins.

## Related

`domains/commerce/cart-checkout.md` · `domains/billing/vat-egypt.md` · `domains/commerce/shipping.md` · `domains/commerce/promotions-pricing-rules.md` · `backend/data/money.md` · `domains/commerce/order-invoices.md`
