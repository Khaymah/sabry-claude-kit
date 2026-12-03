# BNPL providers at checkout

- **Situation:** offering a buy-now-pay-later provider as a payment method (valU, Sympl, Souhoola, Aman, Contact and similar), "قسطها مع valU", the customer's approval and OTP happen at the provider, down payment, returns on a BNPL order, merchant fee deducted at settlement.
- **Skip when:** we are the lender and own the schedule (`domains/fintech/installments.md`, `domains/fintech/credit-limits.md`). When the BNPL method sits inside a card gateway's hosted page, `domains/payments-egypt/gateway-checkout.md` is the base and this file adds only the BNPL differences.
- **Decision:** a BNPL payment is a payment attempt whose provider owns the customer's schedule: our order is paid only on the verified provider confirmation for exactly the amount we asked (the full total, or the total minus a down payment we collected as its own attempt), and returns go back through the provider, never as cash to the customer. Eligibility minimums and maximums, excluded categories, tenors, down-payment rules, merchant discount rates and settlement lag are per-provider configuration rows confirmed with the owner's contract and the provider's current docs; names, codes and the response shape the project uses win, while server-side amounts, signature checks and idempotency stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One provider, full amount financed, refunds handled by staff in the provider portal and recorded |
| Standard | Down payments, partial returns, settlement matching, provider credentials per tenant |
| Advanced | Several providers routed by eligibility, merchant-subsidised promotions, in-store (POS) flows |

## Rules

### Minimum — always, never cut

- The amount comes from our order (`backend/data/money.md`); the browser chooses the method, never the amount, tenor or provider merchant id.
- Eligibility is checked server-side from `BnplProviderConfigs (TenantId, Provider, MinMinor, MaxMinor, ExcludedCategoryIds, EffectiveFrom)`; an ineligible cart hides the method, and a direct call is `409 BNPL_NOT_ELIGIBLE`.
- One `PaymentAttempts` row per BNPL try with `Method = 'Bnpl'` and `Provider`; at most one open BNPL attempt per order: partial unique `(TenantId, OrderId) WHERE "Method" = 'Bnpl' AND "Status" = 'Pending'`.
- Paid only when the verified confirmation's amount and currency equal the attempt amount and the provider status is final approved; the transition reuses the checkout one (`domains/payments-egypt/gateway-checkout.md`).
- The merchant fee is never subtracted from the order total; it is its own expense entry when the settlement arrives (`domains/fintech/reconciliation.md`).
- Customer phone and national ID sent to the provider are the minimum it needs, never logged; the customer's OTP is entered at the provider, never through us.
- Refunds use the provider's refund or cancel call with our refund row's idempotency key (`domains/payments-egypt/gateway-refunds-voids.md`); a partial refund the provider does not support goes to `NeedsReview`.

### Standard — adds

- Down payment collected by us: two linked attempts (card for the down payment, BNPL for the rest); the order is paid only when both are `Paid`. If one fails, a compensation job voids or refunds the other.
- Stock is reserved while the provider decides (`domains/inventory/reservations.md`); the hold lasts at least the provider's session expiry.
- A confirmation after the reservation expired or the order closed follows `PaidOnClosedOrder` and is refunded through the provider.
- Partial approval (the provider approves less than asked) does not pay the order; the rest is a separate attempt only if the owner allows it.
- Monthly amounts shown before approval come from the provider's calculator API or a config row marked indicative; "0% interest" is shown only while a dated promotion row says so.
- Provider credentials are per tenant, encrypted, chosen from the session's tenant (`security/secrets.md`); a callback is matched only to attempts of the merchant account whose secret verified it.
- Settlement lines (gross, fee, net, refunds netted) are matched per attempt by provider reference.

### Advanced — adds

- Routing across providers by eligibility and the customer's choice; each provider is one adapter.
- A merchant-subsidised promotion records the subsidy as its own expense entry per order.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Cart of 450.00 EGP, provider minimum 500.00 | Method hidden; a direct call gets `409 BNPL_NOT_ELIGIBLE` |
| Provider approves 6,000.00 of a 7,500.00 order | Attempt `PartiallyApproved`; order stays `PendingPayment`; nothing shipped |
| Down payment card paid, BNPL declined | Order stays unpaid; the card attempt is voided inside the void window or refunded; one compensation per attempt |
| Confirmation arrives after the reservation expired and stock was sold | `PaidOnClosedOrder`; refund through the provider; never shipped |
| Customer returns one of three items | Provider partial refund when supported (reduces the customer's plan at the provider); otherwise `NeedsReview`; never cash to the customer |
| Callback with a bad signature, or replayed | Bad signature `401` and nothing changes; replay deduped by event id |
| Callback from tenant B's merchant account carrying tenant A's order reference | Attempt lookup is scoped to the verified merchant account; not found, stored as unmatched, alert |
| Merchant fee changes with a new contract | New config row with `EffectiveFrom`; settlements reconcile against the row in force at the transaction date |
| Data at 100×: sale night, 50 BNPL approvals a second | Provider calls run outside DB transactions, at most 10 in flight per provider, over it `503 OVERLOADED` with `Retry-After`; the poller reads pending attempts 100 at a time by partial index `(NextCheckAt) WHERE "Status" = 'Pending'` |
| Twice / parallel: customer presses "pay with BNPL" twice | The order lock and the partial unique index allow one open attempt; if both reach the provider, only the first saved redirect is kept (`WHERE "RedirectUrl" IS NULL`) and both get it |
| Old BNPL orders recorded as generic card payments | Left as they are; settlement matching uses the provider reference, and new attempts carry `Method = 'Bnpl'` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function StartBnplAttempt(TenantId: string, CustomerId: string, OrderId: string, Provider: string, Now: Date) {
  const Attempt = await db.transaction(async (Tx) => {
    const [Order] = await Tx.select().from(Orders)
      .where(and(eq(Orders.Id, OrderId), eq(Orders.TenantId, TenantId), eq(Orders.CustomerId, CustomerId))).for("update")
    if (!Order) throw new AppError("ORDER_NOT_FOUND", 404)
    if (Order.Status !== "PendingPayment") throw new AppError("ORDER_NOT_PAYABLE", 409)
    const [Config] = await Tx.select().from(BnplProviderConfigs)
      .where(and(eq(BnplProviderConfigs.TenantId, TenantId), eq(BnplProviderConfigs.Provider, Provider), lte(BnplProviderConfigs.EffectiveFrom, Now)))
      .orderBy(desc(BnplProviderConfigs.EffectiveFrom)).limit(1)
    const Amount = Order.TotalMinor - Order.DownPaidMinor
    const Excluded = await HasExcludedCategory(Tx, TenantId, OrderId, Config?.ExcludedCategoryIds ?? [])
    if (!Config || Amount < Config.MinMinor || Amount > Config.MaxMinor || Excluded) throw new AppError("BNPL_NOT_ELIGIBLE", 409)
    const [Open] = await Tx.select().from(PaymentAttempts)
      .where(and(eq(PaymentAttempts.TenantId, TenantId), eq(PaymentAttempts.OrderId, OrderId), eq(PaymentAttempts.Method, "Bnpl"), eq(PaymentAttempts.Status, "Pending")))
    if (Open) return Open
    const [Row] = await Tx.insert(PaymentAttempts).values({
      TenantId, OrderId, Method: "Bnpl", Provider, AmountMinor: Amount, Currency: Order.Currency,
      MerchantOrderId: crypto.randomUUID(), Status: "Pending",
    }).returning()
    return Row
  })
  if (Attempt.RedirectUrl) return Attempt
  const Session = await BnplAdapters[Provider].CreateSession(TenantId, Attempt)
  const [Saved] = await db.update(PaymentAttempts).set({ ProviderOrderId: Session.ProviderOrderId, RedirectUrl: Session.RedirectUrl })
    .where(and(eq(PaymentAttempts.Id, Attempt.Id), eq(PaymentAttempts.TenantId, TenantId), isNull(PaymentAttempts.RedirectUrl)))
    .returning()
  if (Saved) return Saved
  const [Current] = await db.select().from(PaymentAttempts)
    .where(and(eq(PaymentAttempts.Id, Attempt.Id), eq(PaymentAttempts.TenantId, TenantId)))
  return Current
}
```

The order row lock serialises two clicks, so the second finds the open attempt. The provider session is created after commit, keyed by our `MerchantOrderId`, so a crash between the two leaves a pending attempt the poller resolves; a second click that arrives before the redirect is saved may create a second provider session, and the `IS NULL` guard keeps the first one saved. Confirmations go through the checkout's `ApplyPaymentResult` with the amount compared to `Attempt.AmountMinor`.

## Verify

- [ ] `[M]` A tampered amount or tenor in the request has no effect on the provider session.
- [ ] `[M]` A confirmation for less than the attempt amount does not mark the order paid.
- [ ] `[S]` Down payment paid plus BNPL declined ends with the down payment voided or refunded exactly once.
- [ ] `[S]` A partial return issues a provider partial refund or lands in `NeedsReview`, never a cash refund.
- [ ] `[A]` A settlement line's fee outside the configured rate is flagged `Mismatched`.

## Pitfalls

- **Marking paid on the redirect back from the provider** → unapproved orders ship → verified confirmation only.
- **Netting the merchant fee into the order total** → revenue, VAT and refunds all off → separate expense entry.
- **Refunding a BNPL order in cash** → the customer keeps paying the provider and holds the cash → refund through the provider.
- **Hard-coding minimums and tenors** → wrong after the next contract → dated config rows.

## Related

`domains/payments-egypt/gateway-checkout.md` · `domains/payments-egypt/gateway-refunds-voids.md` · `domains/fintech/reconciliation.md` · `domains/inventory/reservations.md` · `backend/reliability/outbound-calls.md` · `backend/data/money.md`
