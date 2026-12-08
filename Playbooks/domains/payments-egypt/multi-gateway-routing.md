# Routing payments across several gateways

- **Situation:** the merchant has two or more gateways at once (Paymob and Kashier, an EGP and a USD account, a bank gateway for installments), "use B for wallets and A for cards", "if Paymob is down send customers to Kashier", the cheapest gateway per method, "the customer was charged on both gateways", refunds that went to the wrong gateway.
- **Skip when:** moving from one provider to another over a planned date (`integrations/provider-switching.md`, whose `ProviderRoutes` and `RouteFor` this file uses); what to do while a provider is down in general (`quality/reliability/dependency-outage.md`); one gateway only.
- **Decision:** one routing function picks an ordered list of connections for each new payment attempt from the tenant's routes, filtered by what each connection supports (method, currency, amount range, installments) and its health, then ordered by priority and expected cost; the chosen `ConnectionId` is stored on the attempt and every follow-up (callback, inquiry, refund, void, saved-card charge) uses that stored connection; failover to the next connection happens only when the first provably never created the payment (refused, `4xx`/`5xx` on create, breaker open, or an inquiry that finds nothing), never after the customer reached the gateway's page or while the outcome is unknown. Route rules, health thresholds and codes are defaults when the project has none; the owner's contracts win, while the stored connection per attempt, one live attempt per order and no failover on unknown outcomes are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Two gateways split by method or currency, fixed rules |
| Standard | Health-based failover on create, per-tenant overrides, reconciliation per connection |
| Advanced | Cost- and success-rate-based ordering, per-bank or per-BIN preferences, automatic route review |

## Rules

### Minimum — always, never cut

- Every `PaymentAttempts` row stores `Provider`, `ConnectionId` and `RouteReason` at creation; refunds, voids, inquiries and callbacks load the connection from the row, never "the current route" (`integrations/provider-switching.md`).
- Saved-card charges go to the connection that holds the token (`domains/payments-egypt/saved-cards-tokenization.md`); tokens never cross gateways. If that connection is down, the renewal waits (dunning outage rule, `domains/billing/dunning.md`), it is not rerouted.
- One live attempt per order across all gateways: starting a payment locks the order row and reuses a `Pending` attempt (`domains/payments-egypt/gateway-checkout.md`); a second gateway is tried only after the first attempt is `CreateFailed`.
- Failover only before the provider created anything: a definite refusal → the attempt becomes `CreateFailed` and a new attempt (new `MerchantOrderId`) goes to the next connection. A timeout or dropped connection on create → inquire the first provider by `MerchantOrderId`; only "not found" allows failover.
- A late success on an attempt we gave up on is still applied by the normal transition; a second success for the same order is `Duplicate` and refunded on its own gateway (`domains/payments-egypt/gateway-refunds-voids.md`).
- Routes come only from the tenant's own connections; a client-sent `ConnectionId` or provider name is ignored. No supporting connection → `409 NO_ROUTE_FOR_METHOD`.

### Standard — adds

- Support filter per connection: methods, currencies, min and max amount, installment tenors, live vs sandbox mode (`integrations/provider-sandbox-testing.md`); the checkout shows only methods some healthy connection supports.
- Health: a circuit breaker per connection on create calls (open after 5 failures in 60 seconds, half-open after 30 seconds), shared across app instances (`quality/reliability/dependency-outage.md`); an open breaker removes the connection from the list.
- Order: tenant rule priority first (the contract may require a minimum volume on a gateway), then expected fee from `MethodFeeRates` (`domains/payments-egypt/method-fees-surcharges.md`).
- The same order keeps the same first-choice connection on every retry, so a customer does not bounce between gateway pages; only a `CreateFailed` moves it.
- Reconciliation, fee checks and settlement run per connection (`domains/fintech/reconciliation.md`); totals per gateway are never mixed.
- `RouteReason` (`TenantRule`, `Cheapest`, `Failover:<previous connection>`, `OnlySupporter`) feeds a weekly route report.

### Advanced — adds

- Success-rate ordering per method and issuing bank over a rolling window with a minimum sample (default 200 attempts), keeping a floor share on every connection so stats stay fresh.
- BIN-based routing is possible only when the card's first digits are known before choosing, which hosted pages usually prevent; do not collect card digits on our page to get them (PCI scope).
- Retrying a declined card on another acquirer (cascading) only where the acquirers' and schemes' rules allow it, never for hard declines (`domains/payments-egypt/three-ds-failures-retries.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Gateway A returns `503` on create | Attempt `CreateFailed`; new attempt on B, `RouteReason = Failover:A`; if B refuses too, its attempt is closed and the customer gets `503 PROVIDER_UNAVAILABLE` with `Retry-After` |
| Gateway A times out on create | Inquiry at A by `MerchantOrderId`: found → keep it; not found → fail over to B |
| Customer is on A's 3-D Secure page and A is slow | No failover; the attempt stays `Pending` until callback, inquiry or expiry |
| Late success on A after the customer paid on B | `Duplicate` on A; refunded through A |
| Saved card from A, routing rules now prefer B | Charged on A; A down → renewal deferred, not moved |
| USD invoice, only B accepts USD | B chosen with `RouteReason = OnlySupporter` |
| Installments requested, no healthy connection supports the tenor | `409 NO_ROUTE_FOR_METHOD`; the page offers other methods |
| Client posts `ConnectionId` of another tenant's gateway | Ignored; routes come from the session tenant's connections only |
| Refund of a payment made on a connection now disabled for new payments | Refund goes to the original connection, which stays active for follow-ups until retired |
| Old attempts without `ConnectionId` | Backfilled from the provider's ids and the tenant's single connection at that time; ambiguous ones are listed for staff before any refund |
| Data at 100×: 300 checkouts a second | Routes and breaker state from an in-memory snapshot refreshed every 60 seconds or on change; no route query per checkout; attempt insert is the only write |
| Twice / parallel: double click on Pay while a failover is in progress | Order row lock: the second waits, then reuses the live attempt on B; one attempt per order |

## Example — Standard, Bun + Hono + Drizzle

```ts
export type TCandidate = {
  ConnectionId: string; Provider: string; Methods: string[]; Currencies: string[]; MinMinor: bigint; MaxMinor: bigint | null
  Priority: number; Healthy: boolean; ExpectedFeeMinor: bigint
}

export function OrderConnections(Candidates: TCandidate[], Method: string, Currency: string, AmountMinor: bigint) {
  return Candidates
    .filter((C) => C.Healthy && C.Methods.includes(Method) && C.Currencies.includes(Currency)
      && AmountMinor >= C.MinMinor && (C.MaxMinor === null || AmountMinor <= C.MaxMinor))
    .sort((A, B) => A.Priority - B.Priority || (A.ExpectedFeeMinor < B.ExpectedFeeMinor ? -1 : A.ExpectedFeeMinor > B.ExpectedFeeMinor ? 1 : 0))
}

export async function CreateWithFailover(TenantId: string, AttemptId: string, Ordered: TCandidate[]) {
  let Current = await LoadAttempt(TenantId, AttemptId)
  for (let I = 0; I < Ordered.length; I++) {
    const Result = await Gateways.For(Current.ConnectionId).CreateIntention(Current)
    if (Result.Kind === "Created") return Result
    const Absent = Result.Kind === "NotCreated" || (await Gateways.For(Current.ConnectionId).Inquire(Current.MerchantOrderId)).Kind === "NotFound"
    if (!Absent) return Result
    const Next = Ordered[I + 1]
    const Replacement = await db.transaction(async (Tx) => {
      const Closed = await Tx.update(PaymentAttempts).set({ Status: "CreateFailed" })
        .where(and(eq(PaymentAttempts.Id, Current.Id), eq(PaymentAttempts.TenantId, TenantId), eq(PaymentAttempts.Status, "Pending")))
        .returning({ Id: PaymentAttempts.Id })
      if (Closed.length === 0) throw new AppError("ATTEMPT_CHANGED", 409)
      if (!Next) return null
      const [Row] = await Tx.insert(PaymentAttempts).values({
        ...NewAttemptFields(Current), ConnectionId: Next.ConnectionId, Provider: Next.Provider,
        MerchantOrderId: crypto.randomUUID(), Status: "Pending", RouteReason: `Failover:${Current.ConnectionId}`,
      }).returning()
      return Row
    })
    if (!Replacement) break
    Current = Replacement
  }
  throw new AppError("PROVIDER_UNAVAILABLE", 503)
}
```

`RouteCandidates(TenantId)` returns the tenant's candidates from the cached `ProviderRoutes` snapshot (as `RouteFor` reads it) with each connection's support list, breaker state and expected fee; the attempt is created on `OrderConnections(...)[0]`, so `Ordered[0]` is the connection the attempt was created on; when every connection refused, the last attempt is closed and the route answers `503 PROVIDER_UNAVAILABLE` with `Retry-After`. No transaction is open during a provider call; the switch to the next connection is one short transaction whose conditional update fails if a callback moved the attempt meanwhile. `NewAttemptFields` copies tenant, order, method, amount and currency from the closed attempt; the amount is never taken from the request.

## Verify

- [ ] `[M]` A refund on a payment made through A calls A even when routes now prefer B.
- [ ] `[M]` A create timeout followed by an inquiry that finds the payment does not fail over.
- [ ] `[S]` A `503` on A creates a `CreateFailed` row and a new attempt on B with `RouteReason = Failover:A`.
- [ ] `[S]` With A's breaker open, new checkouts go to B without calling A.
- [ ] `[A]` The weekly route report shows share, success rate and fees per connection and method.

## Pitfalls

- **Failing over on a timeout** → the customer is charged on both gateways → inquire first.
- **Refunding through the "current" gateway** → the refund fails or hits the wrong account → the attempt's stored connection.
- **Moving saved-card renewals to the healthy gateway** → the token is unknown there → wait for the token's gateway.
- **Cost routing without the contract's volume commitments** → a penalty at the year's end → tenant rule priority first.

## Related

`integrations/provider-switching.md` · `quality/reliability/dependency-outage.md` · `domains/payments-egypt/gateway-checkout.md` · `domains/payments-egypt/method-fees-surcharges.md` · `integrations/paymob-specifics.md` · `integrations/kashier-paytabs-tap.md` · `integrations/stripe.md`
