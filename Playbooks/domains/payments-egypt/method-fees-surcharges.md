# Payment method fees and surcharges

- **Situation:** what each payment method costs the merchant (card MDR, wallet fee, Fawry fee, installment or BNPL merchant fee, VAT on the gateway's fee), "the gateway took more than the contract says", "نحمّل العميل رسوم الدفع بالكارت؟", a convenience or card surcharge, COD fee, which method is cheapest for us, the fee changed on the 1st of the month.
- **Skip when:** fees we charge our own customers for wallet transfers or bill payments (`domains/fintech/fee-pricing-engine.md`, whose `ComputeFee` this file reuses); marketplace commissions (`domains/marketplace/commissions.md`); the COD fee as part of order totals (`domains/commerce/checkout-tax-shipping-totals.md`).
- **Decision:** the merchant's cost of each method is a dated `MethodFeeRates` row per gateway connection and method (percent, fixed, min, max, VAT on the fee), confirmed against the acquirer contract by the owner and their accountant, used to store an `ExpectedFeeMinor` on each paid attempt that reconciliation compares with the fee the provider actually deducted; passing a cost to the customer is a separate surcharge line computed on the server from an approved `SurchargeRules` row, shown before the customer chooses, part of the attempt amount, and allowed only for methods where the acquirer contract and the owner's lawyer permit it (default: none for cards). Rates, tolerances, surcharge permission and the VAT treatment are dated rows confirmed by the owner, accountant and lawyer; integer arithmetic, server-side computation and never changing an amount after the attempt exists are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One gateway, fees read from the monthly statement, no surcharge |
| Standard | Expected fee per payment, fee checks in reconciliation, COD or wallet fees passed to the customer |
| Advanced | Several gateways and installment tenors, cost-based routing, fee reports per method and branch |

## Rules

### Minimum — always, never cut

- `MethodFeeRates (TenantId, ConnectionId, Method, Brand, Tenor, Bps, FixedMinor, MinMinor, MaxMinor, VatOnFeeBps, EffectiveFrom, Source, ConfirmedBy)`, unique `(TenantId, ConnectionId, Method, Brand, Tenor, EffectiveFrom) NULLS NOT DISTINCT`; a change is a new dated row, never an overwrite.
- Fee arithmetic is `ComputeFee` of `fee-pricing-engine.md`: integer basis points, half-up, clamped to min and max, VAT on the fee computed separately; never `Amount * 0.0275`.
- A surcharge or method fee is computed on the server when the method is chosen and becomes part of the order total before the attempt is created; the gateway is asked for exactly that amount (`domains/payments-egypt/gateway-checkout.md`). A client-sent fee or surcharge is ignored.
- Changing the method after a quote changes the total: the order is repriced and the old `Pending` attempt can no longer pay it (amount mismatch); the response is `409 PRICE_CHANGED` with the new total, as for the COD fee.
- A surcharge applies only when an approved `SurchargeRules` row (method, bps, fixed, min, max, `ApprovedBy`, `ConfirmedOn`, `EffectiveFrom`) exists; card scheme rules and acquirer contracts often forbid or cap card surcharges, so the default is no card surcharge until the lawyer confirms.
- Fee and surcharge rows are read with the caller's `TenantId`; another tenant's connection or rule id → `404`.

### Standard — adds

- When an attempt becomes `Paid`, `ExpectedFeeMinor` (fee plus VAT on fee) is stored from the rate in force at capture time (the contract may say settlement date; the owner states which).
- Reconciliation compares the settlement line's fee with `ExpectedFeeMinor`: within the tolerance (default 1 piaster per line) is `Matched`, else `Mismatched` (`domains/fintech/reconciliation.md`); a missing rate row flags the attempt `FeeRateMissing`.
- Gross vs net: the provider deducts its fee from settlement; our payment amount stays gross and the fee is its own ledger entry (`domains/fintech/payouts.md` rule), never netted into the payment.
- Refunds: whether the provider returns its fee on a refund is the contract's; record the actual refund fee as a separate entry. A customer surcharge is refunded on a full refund and kept on a partial refund unless the owner's lawyer says otherwise; the rule is a setting.
- VAT on a customer surcharge or COD fee follows the accountant's treatment (part of the taxable supply by default) through `checkout-tax-shipping-totals.md`.
- Installments and BNPL: the merchant fee depends on the tenor; each tenor is its own rate row (`domains/fintech/bnpl-providers.md`, `domains/fintech/installments.md`).
- Fee report per method, connection and month from stored `ExpectedFeeMinor` and the actual fees, never recomputed from today's rates.

### Advanced — adds

- Cost-aware routing chooses among connections that support the method using the expected fee (`domains/payments-egypt/multi-gateway-routing.md`).
- Card brand or local-scheme (Meeza) rates as separate rows when the contract prices them differently; the brand comes from the provider's response, never from user input.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Card payment 1,000.00 at 2.75% + 3.00 with 14% VAT on the fee | Fee 30.50 + VAT 4.27 = expected 34.77 |
| Settlement deducts 34.78 for that payment | Within 1 piaster: `Matched` |
| Settlement deducts 40.00 | `Mismatched`, shown to finance with the rate row used |
| Rate changed on 1 December, payment captured 30 November 23:50 Cairo | November rate, chosen by the capture time in Africa/Cairo |
| Approved surcharge 2%, min 2.00, max 50.00, orders of 50.00 and 5,000.00 | Surcharges 2.00 (minimum) and 50.00 (maximum) |
| Customer switches from wallet (no fee) to card (2%) on the pay page | Order repriced, `409 PRICE_CHANGED` with the new total; a new attempt for the new amount |
| Client posts `SurchargeMinor: 0` or a lower fee | Ignored; the server's rule decides |
| 100% coupon, total zero | No payment and no surcharge |
| Old payments with no `ExpectedFeeMinor` | Backfilled from the rate rows by capture date where a row exists; others flagged `FeeRateMissing`, never guessed |
| Staff of tenant A opens tenant B's fee rate id | `404`; nothing returned |
| Data at 100×: 1M paid attempts a month | Expected fee stored once at payment; monthly fee report sums stored columns on index `(TenantId, ConnectionId, PaidAt)` |
| Twice / parallel: the rate seeding migration runs twice | Unique key with `NULLS NOT DISTINCT`: one row per connection, method, brand, tenor and date |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ExpectedFeeFor(Tx: TTx, Attempt: { TenantId: string; ConnectionId: string; Method: string; AmountMinor: bigint }, CapturedAt: Date) {
  const [Rate] = await Tx.select().from(MethodFeeRates)
    .where(and(eq(MethodFeeRates.TenantId, Attempt.TenantId), eq(MethodFeeRates.ConnectionId, Attempt.ConnectionId),
      eq(MethodFeeRates.Method, Attempt.Method), lte(MethodFeeRates.EffectiveFrom, CapturedAt)))
    .orderBy(desc(MethodFeeRates.EffectiveFrom)).limit(1)
  if (!Rate) return null
  const Fee = ComputeFee(Attempt.AmountMinor, [{ FromMinor: 0n, ToMinor: null, FixedMinor: Rate.FixedMinor, Bps: Rate.Bps, MinMinor: Rate.MinMinor, MaxMinor: Rate.MaxMinor }], Rate.VatOnFeeBps)
  return Fee.FeeMinor + Fee.VatMinor
}

export async function SurchargeFor(Tx: TTx, TenantId: string, Method: string, BaseMinor: bigint, At: Date) {
  if (BaseMinor === 0n) return 0n
  const [Rule] = await Tx.select().from(SurchargeRules)
    .where(and(eq(SurchargeRules.TenantId, TenantId), eq(SurchargeRules.Method, Method), lte(SurchargeRules.EffectiveFrom, At),
      sql`${SurchargeRules.ApprovedBy} IS NOT NULL`))
    .orderBy(desc(SurchargeRules.EffectiveFrom)).limit(1)
  if (!Rule || !Rule.Active) return 0n
  return ComputeFee(BaseMinor, [{ FromMinor: 0n, ToMinor: null, FixedMinor: Rule.FixedMinor, Bps: Rule.Bps, MinMinor: Rule.MinMinor, MaxMinor: Rule.MaxMinor }], 0n).FeeMinor
}
```

`ExpectedFeeFor` shows the generic row; with brand or tenor rows the `WHERE` also matches the attempt's `Brand` and `Tenor`, falling back to the row where they are null. `SurchargeFor` runs inside the totals function of `checkout-tax-shipping-totals.md`, in the slot where the COD fee is added, so the VAT treatment and the order's `CHECK` stay in one place. `EffectiveFrom` is a `timestamptz` at 00:00 Africa/Cairo of the contract date, so `lte` against the capture time picks the right day. The latest approved row wins; a row with `Active = false` switches the surcharge off from its date.

## Verify

- [ ] `[M]` No surcharge is applied for a method without an approved rule; a client-sent fee changes nothing.
- [ ] `[M]` Switching method after the attempt was created returns `409 PRICE_CHANGED`; the old attempt cannot pay the new total.
- [ ] `[S]` 1,000.00 at 2.75% + 3.00 with 14% VAT stores an expected fee of 34.77.
- [ ] `[S]` A settlement fee off by more than the tolerance becomes `Mismatched`.
- [ ] `[S]` A rate change applies only to payments captured after its date.

## Pitfalls

- **Netting the fee into the payment amount** → payments no longer match orders and refunds go wrong → gross payment, fee as its own entry.
- **Adding a surcharge on the gateway page or after the attempt** → callback amount mismatch, order never paid → surcharge in the order total first.
- **Fee rates as constants in code** → wrong history after a contract change → dated rows.
- **Assuming card surcharges are allowed** → contract breach or a consumer complaint → off until the lawyer confirms.

## Related

`domains/fintech/fee-pricing-engine.md` · `domains/fintech/reconciliation.md` · `domains/commerce/checkout-tax-shipping-totals.md` · `domains/payments-egypt/gateway-checkout.md` · `domains/fintech/bnpl-providers.md` · `backend/data/money.md`
