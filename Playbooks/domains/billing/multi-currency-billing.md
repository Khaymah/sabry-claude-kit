# Billing customers in several currencies

- **Situation:** the SaaS bills Egyptian customers in EGP and Gulf or foreign customers in USD, SAR or AED; "العميل عايز يدفع بالدولار", plan prices per currency, a customer who wants to switch currency, an "EGP 100 off" coupon used on a USD invoice, a USD invoice that must also show EGP for the Tax Authority, the gateway only settles EGP.
- **Skip when:** everything is billed in one currency. Books, exchange-rate tables, realised FX gain or loss: `domains/accounting/multi-currency.md`; storefront price lists per currency: `domains/commerce/multi-store-multi-currency.md`.
- **Decision:** the billing currency is fixed per subscription when it starts, chosen only among the plan's explicit `PlanPrices` rows for that currency (never a live conversion), and every invoice, credit balance, payment attempt and refund of that subscription stays in that currency end to end; a foreign-currency invoice also freezes at issue the rate, source and date and the functional (EGP) amount per line using `ToFunctional` from `domains/accounting/multi-currency.md`. The rate source, which currencies are offered and status codes are the owner's and accountant's; one currency per subscription, integer minor units with the exponent table, and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few foreign customers, USD prices typed per plan, invoices issued by hand |
| Standard | Price rows per currency, automatic billing runs, a gateway connection per currency, e-invoices with EGP equivalents |
| Advanced | Many currencies, MRR in a reporting currency, settlement in a different currency from the charge |

## Rules

### Minimum — always, never cut

- `PlanPrices (TenantId, PlanId, Currency, PriceMinor, EffectiveFrom)` unique `(TenantId, PlanId, Currency, EffectiveFrom)`; a plan is sellable in a currency only when a row exists. Requested currency without a row → `409 PLAN_CURRENCY_UNAVAILABLE`.
- `Subscriptions.Currency` and `PriceMinor` are copied from that row at subscribe time (`domains/billing/subscriptions.md`); invoices, `PaymentAttempts`, credit balances and refunds carry the same `Currency`, and a `CHECK` or guard refuses any mix.
- Minor units by the exponent table (`EGP`/`USD`/`SAR`/`AED` 2, `KWD`/`BHD`/`OMR` 3, `backend/data/money.md`); never assume two decimals.
- Never add amounts of different currencies; totals and reports group by currency first.
- The charge goes to a gateway connection that accepts that currency; none → `409 CURRENCY_NOT_SUPPORTED_BY_GATEWAY` before any attempt row is created (`domains/payments-egypt/multi-gateway-routing.md`).
- Plan and customer are loaded with the caller's `TenantId`; another tenant's plan id → `404 PLAN_NOT_FOUND`. The client chooses a currency only among existing price rows; it never sends a price.

### Standard — adds

- The currency is locked once the first invoice is issued. Changing it is a new subscription in the new currency from the next period start; no proration across currencies, and a credit balance in the old currency is refunded or kept, never converted (`domains/billing/customer-credit-balance.md`). A mid-period request → `409 CURRENCY_CHANGE_NOT_ALLOWED`.
- Price rows in other currencies are maintained explicitly; when generated from EGP, a reviewed job stores the rate it used and rounds to the owner's price points (`domains/commerce/multi-store-multi-currency.md`).
- Fixed-amount coupons carry a currency and apply only to invoices in it → `409 COUPON_CURRENCY_MISMATCH`; percentage coupons work in any currency (`domains/billing/coupons.md`).
- Foreign invoices store `RateToFunctional`, `RateSource`, `RateDate` and `FunctionalTotalMinor` at issue; the functional amount is computed per line with `ToFunctional` and summed, never converted once on the total. Rate from `ExchangeRates` for the invoice's Cairo date; a missing rate blocks issue (`domains/accounting/multi-currency.md`), and the run retries that invoice later.
- The e-invoice of a foreign-currency sale carries the foreign amounts, the rate and the EGP equivalents the Tax Authority requires; confirm field names and the rate source with the accountant and the current ETA docs (`domains/accounting/e-invoice-egypt.md`).
- A payment that arrives in another currency (customer's bank converted it) is allocated by finance at the stated settlement rate, with the difference posted as realised FX by the accounting rules; the billing code never guesses a rate.
- When the gateway settles a USD charge into an EGP account, reconciliation compares the charge in USD and records the provider's rate separately (`domains/fintech/reconciliation.md`).

### Advanced — adds

- Reports in a reporting currency use each invoice's stored functional amount, never today's rate for past invoices; MRR converts per month by a stated rule (`domains/billing/mrr-revenue-reports.md`).
- Per-currency dunning and reminders carry the right symbol and format in Arabic and English (`frontend/rtl-i18n.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer asks for USD on a plan with only an EGP row | `409 PLAN_CURRENCY_UNAVAILABLE`; no subscription |
| Client posts `Currency: "USD"` hoping for a cheaper converted price | Only existing `PlanPrices` rows count; the USD row's own price is charged, or `409` if none |
| USD subscriber asks to switch to EGP mid-period | `409 CURRENCY_CHANGE_NOT_ALLOWED`; offered a new EGP subscription from the next period start |
| USD invoice of 19.99 at a rate of 48.5123 EGP | Functional line 969.76 EGP, stored with the rate, source and date; reprinting later shows the same figures |
| KWD 1.250 at 160.123456 EGP per KWD | Exponent 3: 1250 minor units → 200.15 EGP; never treated as 12.50 |
| No rate for the invoice date (holiday, feed down) | Issue of that invoice blocked and retried; other invoices in the run continue |
| "100 EGP off" coupon on a USD invoice | `409 COUPON_CURRENCY_MISMATCH`; invoice unchanged |
| Only the EGP merchant account is connected and the invoice is USD | `409 CURRENCY_NOT_SUPPORTED_BY_GATEWAY`; staff alerted; no attempt row |
| Old subscriptions with no `Currency` | Backfilled to the tenant's functional currency (EGP) after checking their invoices; any mismatch is listed for the owner before the next run |
| Staff of tenant A loads tenant B's plan id | `404 PLAN_NOT_FOUND` |
| Data at 100×: 1M invoices in 4 currencies, revenue per month | Sums by `(Currency, month)` on index `(TenantId, IssuedAt)` plus one sum of `FunctionalTotalMinor`; no per-row conversion at report time |
| Twice / parallel: the price-row generation job runs twice for one date | Unique `(TenantId, PlanId, Currency, EffectiveFrom)` with `ON CONFLICT DO NOTHING`: the second inserts nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PriceForSubscribe(Tx: TTx, TenantId: string, PlanId: string, Currency: string, At: Date) {
  const [Plan] = await Tx.select({ Id: Plans.Id }).from(Plans)
    .where(and(eq(Plans.Id, PlanId), eq(Plans.TenantId, TenantId), eq(Plans.Status, "active")))
  if (!Plan) throw new AppError("PLAN_NOT_FOUND", 404)
  const [Price] = await Tx.select({ PriceMinor: PlanPrices.PriceMinor }).from(PlanPrices)
    .where(and(eq(PlanPrices.TenantId, TenantId), eq(PlanPrices.PlanId, PlanId), eq(PlanPrices.Currency, Currency), lte(PlanPrices.EffectiveFrom, At)))
    .orderBy(desc(PlanPrices.EffectiveFrom)).limit(1)
  if (!Price) throw new AppError("PLAN_CURRENCY_UNAVAILABLE", 409)
  if (!(await GatewayAccepts(Tx, TenantId, Currency))) throw new AppError("CURRENCY_NOT_SUPPORTED_BY_GATEWAY", 409)
  return { Currency, PriceMinor: Price.PriceMinor }
}

export function FunctionalLines(Lines: { GrossMinor: bigint }[], Currency: string, RateScaled: bigint) {
  const Exp = CURRENCY_EXPONENT[Currency]
  if (Exp === undefined) throw new AppError("MONEY_CURRENCY_UNSUPPORTED", 400)
  const Functional = Lines.map((L) => ToFunctional(L.GrossMinor, Exp, CURRENCY_EXPONENT.EGP, RateScaled))
  return { Functional, FunctionalTotalMinor: Functional.reduce((A, B) => A + B, 0n) }
}
```

`ToFunctional` and `RateScaled` (rate × 10^10) are those of `domains/accounting/multi-currency.md`; `CURRENCY_EXPONENT` is the table of `backend/data/money.md`. The issue transaction reads the `ExchangeRates` row for the invoice's Cairo date, stores it on the invoice with `FunctionalLines`' result, then takes the number last.

## Verify

- [ ] `[M]` A plan with no USD row cannot be bought in USD; a posted currency never changes the price.
- [ ] `[M]` No query sums `TotalMinor` across currencies (`grep` reports for `SUM` without `GROUP BY "Currency"`).
- [ ] `[S]` 19.99 USD at 48.5123 stores 969.76 EGP; a KWD amount converts with exponent 3.
- [ ] `[S]` A missing rate blocks one invoice and the rest of the run completes.
- [ ] `[S]` A fixed EGP coupon on a USD invoice returns `409 COUPON_CURRENCY_MISMATCH`.

## Pitfalls

- **Converting the EGP price at checkout** → the USD price moves every day and invoices cannot be reproduced → explicit price rows.
- **Converting the invoice total once** → EGP lines do not add up to the e-invoice total → per line, then sum.
- **Letting customers flip currency mid-period** → proration in two currencies → new subscription at the next period.
- **Charging USD on an EGP-only merchant account** → the gateway rejects or converts at its own rate → route by currency.

## Related

`domains/accounting/multi-currency.md` · `domains/commerce/multi-store-multi-currency.md` · `domains/billing/subscriptions.md` · `domains/billing/coupons.md` · `domains/accounting/e-invoice-egypt.md` · `backend/data/money.md`
