# 3-D Secure failures and payment retries

- **Situation:** the bank's OTP page fails or never arrives ("الـ OTP مجاش"), "authentication failed", the customer closes the 3-D Secure page, a soft decline (insufficient funds) versus a hard one (lost or stolen card), whether and how the customer may try again, card-testing bots cycling cards on our checkout, "the customer retried and was charged twice", the bank's 3-DS service down.
- **Skip when:** the general checkout and callback flow (`domains/payments-egypt/gateway-checkout.md`); a merchant-initiated renewal that asks for authentication (`domains/payments-egypt/saved-cards-tokenization.md`); the browser and WebView side of the challenge (`frontend/payment-return-ui.md`, `mobile/gateway-payments-webview.md`).
- **Decision:** each try is its own `PaymentAttempts` row whose final result the adapter maps to one `FailureCategory` (`AuthenticationFailed`, `AuthenticationAbandoned`, `SoftDecline`, `HardDecline`, `ProviderError`); the customer may start another try only after the previous attempt is final or confirmed still open by a server-side status inquiry, within limits per order, card and IP (default 5 attempts per order per hour), while the server never retries a customer-initiated payment by itself and never routes around 3-D Secure to make a sale pass. Category names, limits, messages and codes are defaults when the project has none; the owner's rules and the acquirer's terms win, while one live attempt at a time, inquiry before a new try and verified callbacks are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One gateway, customers retry by pressing Pay again, failures shown in plain words |
| Standard | Failure categories, inquiry before retry, attempt limits, hard-decline blocking, card-testing signals |
| Advanced | Failure rates per bank and gateway, retry on another gateway for provider errors, acquirer retry-program limits |

## Rules

### Minimum — always, never cut

- A failed or abandoned 3-D Secure attempt is final for that attempt; a new try is a new attempt row with a new `MerchantOrderId` and the amount read again from the order (`gateway-checkout.md`).
- The success redirect or a `success=true` query string is never proof; only a verified callback or our inquiry changes the attempt (`gateway-checkout.md`).
- The server never re-submits a customer-initiated payment on its own after a failure; the customer decides to try again.
- The customer sees a category message ("your bank could not verify the payment", "the card was declined, try another card"), never the raw bank code; raw codes go to `ProviderCalls`, redacted (`backend/reliability/outbound-calls.md`).
- The order is loaded with the caller's `TenantId` and customer; another tenant's or customer's order id → `404 ORDER_NOT_FOUND`.

### Standard — adds

- Mapping from provider codes to `FailureCategory` lives in each adapter with a contract test per recorded code (`integrations/paymob-specifics.md`, `integrations/kashier-paytabs-tap.md`, `integrations/stripe.md`); an unknown code maps to `SoftDecline` and is logged for review.
- Pay pressed while the last attempt is `Pending`: if it is older than 2 minutes, inquire by `MerchantOrderId` first; `Paid` → show paid; still open → reuse it (`gateway-checkout.md` live-attempt rule); closed or expired at the provider → mark `Expired`, start a new one. A `Pending` attempt with no callback expires after 30 minutes.
- Limits: 5 new attempts per order per hour, 3 failed attempts per card fingerprint per day, 10 per IP per hour (owner's values); over a limit → `429 PAYMENT_ATTEMPTS_EXCEEDED` with `Retry-After`. Counters follow `domains/fintech/fraud-velocity-rules.md`.
- `HardDecline` (lost, stolen, pick-up, closed account) blocks that fingerprint for this customer for 30 days; the message suggests another method, never "try again".
- Many distinct cards failing authentication on one order, customer or IP (default 4 cards in 10 minutes) is card testing: block new attempts from that source, require a challenge (CAPTCHA) and alert.
- Store the authentication result and ECI value returned by the provider on the attempt; chargeback evidence uses them (`domains/fintech/chargebacks.md`).
- `ProviderError` (gateway or bank 3-DS service down, `5xx`) does not count toward the card limits; the page offers another method or a later retry.
- Frictionless approvals (no OTP) are normal and need no special path.

### Advanced — adds

- Failure rate per issuing bank, BIN range and gateway in 5-minute buckets, alerting on spikes; feeds routing decisions (`domains/payments-egypt/multi-gateway-routing.md`).
- A `ProviderError` before the customer reached authentication may be retried on another gateway; a decline never is. Scheme programs charge for excessive retries of declined cards: confirm limits with the acquirer.

## Edge cases

| Case | Expected behaviour |
|---|---|
| OTP never arrives, customer closes the page | Attempt stays `Pending`; inquiry on the next Pay, or `Expired` after 30 minutes; the order stays payable |
| Customer presses Pay 2 minutes after abandoning | Inquiry first: still open at the provider → the same attempt's page is reused; no second gateway order |
| Old abandoned attempt succeeds after a new attempt also succeeded | The later success is `Duplicate` and is refunded (`gateway-checkout.md`, `gateway-refunds-voids.md`) |
| Forged return URL with `success=true` | Ignored; the page polls our status, which stays unpaid |
| 6th attempt on one order within an hour | `429 PAYMENT_ATTEMPTS_EXCEEDED` with `Retry-After`; no attempt row |
| 4 different cards fail authentication on one order in 10 minutes | Card-testing block: `429`, challenge required, risk alert |
| "Lost card" | `HardDecline`; fingerprint blocked for this customer for 30 days |
| Bank 3-DS service unavailable | `ProviderError`; not counted against the card; customer offered another method |
| Customer opens another tenant's or customer's order id to pay | `404 ORDER_NOT_FOUND` before any inquiry; no attempt, no provider call |
| Old attempts recorded before categories existed | `FailureCategory` null, shown as "failed"; reports group them as `Unknown` |
| Data at 100×: 1,000 attempts a minute during a sale | Limits read counters by key in one statement; attempts index `(TenantId, OrderId, CreatedAt)`; inquiries run only for `Pending` attempts older than 2 minutes, never for all |
| Twice / parallel: double click on "Try again" | The order row lock lets one create or reuse the attempt; the second returns the same attempt |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function StartRetry(Ctx: { TenantId: string; CustomerId: string }, OrderId: string, Method: string, Now: Date) {
  const OrderScope = and(eq(Orders.Id, OrderId), eq(Orders.TenantId, Ctx.TenantId), eq(Orders.CustomerId, Ctx.CustomerId))
  const [Owned] = await db.select({ Id: Orders.Id }).from(Orders).where(OrderScope)
  if (!Owned) throw new AppError("ORDER_NOT_FOUND", 404)
  const [Last] = await db.select().from(PaymentAttempts)
    .where(and(eq(PaymentAttempts.TenantId, Ctx.TenantId), eq(PaymentAttempts.OrderId, OrderId)))
    .orderBy(desc(PaymentAttempts.CreatedAt)).limit(1)
  if (Last?.Status === "Pending" && Now.getTime() - Last.CreatedAt.getTime() > 120_000) {
    const Inquiry = await Gateways.For(Last.ConnectionId).Inquire(Last.MerchantOrderId)
    if (Inquiry.Kind === "Final") await ApplyPaymentResult(Inquiry.Verified, Now)
    if (Inquiry.Kind === "Closed") await ExpireAttempt(Ctx.TenantId, Last.Id)
  }
  const Attempt = await db.transaction(async (Tx) => {
    const [Order] = await Tx.select().from(Orders).where(OrderScope).for("update")
    if (!Order) throw new AppError("ORDER_NOT_FOUND", 404)
    if (Order.Status !== "Pending") throw new AppError("ORDER_NOT_PAYABLE", 409)
    const [Live] = await Tx.select().from(PaymentAttempts)
      .where(and(eq(PaymentAttempts.TenantId, Ctx.TenantId), eq(PaymentAttempts.OrderId, OrderId), eq(PaymentAttempts.Status, "Pending"),
        eq(PaymentAttempts.Method, Method), eq(PaymentAttempts.AmountMinor, Order.TotalMinor)))
    if (Live) return Live
    const [Recent] = await Tx.select({ Count: sql<number>`count(*)::int` }).from(PaymentAttempts)
      .where(and(eq(PaymentAttempts.TenantId, Ctx.TenantId), eq(PaymentAttempts.OrderId, OrderId), gt(PaymentAttempts.CreatedAt, new Date(Now.getTime() - 3_600_000))))
    if (Recent.Count >= 5) throw new AppError("PAYMENT_ATTEMPTS_EXCEEDED", 429, { RetryAfter: 600 })
    const [Route] = OrderConnections(RouteCandidates(Ctx.TenantId), Method, Order.Currency, Order.TotalMinor)
    if (!Route) throw new AppError("NO_ROUTE_FOR_METHOD", 409)
    const [Row] = await Tx.insert(PaymentAttempts).values({
      TenantId: Ctx.TenantId, OrderId, Provider: Route.Provider, ConnectionId: Route.ConnectionId,
      Method, MerchantOrderId: crypto.randomUUID(), Status: "Pending", AmountMinor: Order.TotalMinor, Currency: Order.Currency,
    }).returning()
    return Row
  })
  return Attempt
}
```

Ownership is checked before the inquiry, so another customer's order id never triggers a provider call. The inquiry runs before the transaction, so no lock is held on network time. The caller creates the gateway intention for a new row after commit and returns its redirect; for a reused row it returns the stored redirect. The error middleware turns `Details.RetryAfter` (seconds) into the `Retry-After` header. `OrderConnections` and `RouteCandidates` are the routing of `multi-gateway-routing.md` (a `CreateFailed` there moves the order to the next connection); card and IP limits run in the fraud evaluation before this function.

## Verify

- [ ] `[M]` A forged `success=true` return leaves the order unpaid.
- [ ] `[M]` Pay pressed twice at once yields one live attempt.
- [ ] `[S]` An abandoned attempt is inquired before a new one is created; a provider-side success marks the order paid instead.
- [ ] `[S]` The 6th attempt in an hour returns `429` with `Retry-After`.
- [ ] `[S]` A hard decline blocks that card fingerprint; a provider error does not count against it.

## Pitfalls

- **Creating a new attempt while the last one may still complete** → two successful charges → inquire, reuse or expire first.
- **Showing raw bank codes** → confused customers and leaked risk signals → category messages.
- **Retrying declines automatically on another gateway** → scheme fines and angry customers → only provider errors before authentication.
- **No attempt limits** → card-testing bots use the checkout as an oracle → per order, card and IP limits.

## Related

`domains/payments-egypt/gateway-checkout.md` · `domains/fintech/fraud-velocity-rules.md` · `domains/fintech/chargebacks.md` · `frontend/payment-return-ui.md` · `mobile/gateway-payments-webview.md` · `domains/payments-egypt/saved-cards-tokenization.md`
