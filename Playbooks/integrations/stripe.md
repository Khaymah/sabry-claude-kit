# Stripe

- **Situation:** card payments or subscriptions through Stripe (Payment Intents, Checkout, Billing, Connect), "Stripe webhook signature failed", "the customer was charged twice", events arriving out of order, `429` from Stripe during a sale, matching Stripe payouts to our orders, a Gulf or foreign-entity client that bills in USD.
- **Skip when:** the gateway is an Egyptian one (`integrations/paymob-specifics.md`, `integrations/kashier-paytabs-tap.md`). The provider-neutral checkout flow is `domains/payments-egypt/gateway-checkout.md`, refunds `domains/payments-egypt/gateway-refunds-voids.md`, subscription logic `domains/billing/subscriptions.md`; this file adds what is specific to Stripe.
- **Decision:** our server creates every Stripe object from our own row with an `Idempotency-Key` derived from that row's id and our ids in `metadata`; webhooks are verified with `Stripe-Signature` (timestamp plus every `v1`, 5-minute tolerance), recorded once by event id, and the job re-reads the object from the API before changing money state; the account's API version is pinned and upgraded deliberately. Limits and header names were checked in Stripe's docs in late 2026; confirm in the current docs. Names are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One account, Checkout or Payment Intents, a few webhook types |
| Standard | Production money: idempotency everywhere, rate-aware client, refunds, disputes, version pinning |
| Advanced | Connect platforms, high volume, payout and balance reconciliation |

## Rules

### Minimum — always, never cut

- Confirm the client's legal entity is in a country Stripe supports for accounts and payouts (Stripe's country list) before designing around it.
- Every `POST` carries `Idempotency-Key` (up to 255 chars) built from our row: `pi-<PaymentAttemptId>`, `re-<RefundId>`. The same key with different parameters is an error by design; a new amount means a new attempt row and a new key.
- Amounts are integers in the currency's smallest unit; pass `TotalMinor` as is. Zero-decimal and special-case currencies follow Stripe's currency list, not our `CURRENCY_EXPONENT` blindly (`backend/data/money.md`).
- `metadata` holds our ids only (`TenantId`, `OrderId`, `AttemptId`), never personal data or secrets; Stripe limits key count and lengths.
- Verify webhooks on the raw body with the endpoint's `whsec_` secret: split `Stripe-Signature` on `,`, keep `t` and every `v1`, ignore `v0` and the debug entries (`secret`, `destination`, `payload`), HMAC-SHA256 over `<t>.<raw body>`, constant-time compare against each `v1`, reject outside 5 minutes. A tolerance of `0` disables the check: never.
- Test and live endpoints have different secrets; store both per connection and pick by the event's `livemode`, which must equal the connection's `Mode`.
- Answer `2xx` fast, before any business logic; Stripe treats `3xx`, `4xx`, `5xx` and timeouts as failures and retries live events with backoff for up to three days (a sandbox only a few times over hours).

### Standard — adds

- Dedupe on `event.id` in `ProcessedWebhooks`; Stripe may also emit two distinct events for one change, so the job is idempotent on `(object id, our target state)` as well.
- Events are not ordered and `created` has second resolution: never decide order or "already done" by it. The job retrieves the PaymentIntent, Charge or Invoice and applies its current status through our state machine.
- New endpoints can use thin events (the handler fetches the related object) or snapshot events (shape follows the account API version at the time of the event); pick one per endpoint and parse with a schema.
- Pin `Stripe-Version` in the SDK client; upgrading the account version is a release with contract tests on recorded fixtures for every event type we handle.
- Rate limits: global 100 requests/s live and 25/s in a sandbox, most endpoints 25/s, 1,000 updates per PaymentIntent per hour, Search 20 reads/s. A `429` with `Stripe-Rate-Limited-Reason` is our pace (back off with jitter, client-side token bucket); a `429` with code `lock_timeout` and no such header is contention on one object: retry, and serialise writes per object.
- Reads are budgeted (an average of 500 reads per transaction over 30 days): do not poll Stripe for status; use webhooks and our own tables, and the status inquiry only for attempts still pending after 15 minutes.
- Lists page with `limit` (max 100), `starting_after` and `has_more`; filter by `created` ranges instead of walking everything.
- Roll the webhook secret with the overlap Stripe offers (up to 7 days); both secrets verify during it.
- Refunds and disputes arrive as their own events (`charge.refunded`, `charge.dispute.created`); map them to `Refunds` and `domains/fintech/chargebacks.md`, never mutate the payment amount.

### Advanced — adds

- Connect: calls on behalf of a connected account carry `Stripe-Account`; event destinations listen to `@self` or `@accounts` separately; the tenant is resolved from the connected account id we stored, never from metadata.
- Reconciliation from balance transactions: gross, fee and net per charge and refund, grouped by payout; matched to `PaymentAttempts` by `ProviderRef` (`domains/fintech/reconciliation.md`).
- Load tests run against a mock of Stripe, not a sandbox: sandbox limits are lower and latencies differ.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Our create call times out; we retry with the same `Idempotency-Key` | Stripe returns the first result; one PaymentIntent |
| First attempt got a `500` that Stripe saved under the key | The same key replays the `500`; a new attempt row with a new key is created after checking by `metadata.AttemptId` search |
| Retry with the same key but a changed amount | Stripe rejects the mismatch; the adapter maps it to `409 PAYMENT_ATTEMPT_STALE`; checkout creates a new attempt |
| `invoice.paid` arrives before `invoice.created` | Job retrieves the invoice and applies its current state; the late `created` changes nothing |
| Replay of a valid event captured last week | Timestamp outside 5 minutes → `401`; inside it, the `event.id` row makes it a no-op `200` |
| Sandbox event (`livemode: false`) sent to the live endpoint | Wrong secret fails, or `livemode` mismatch is recorded as an anomaly; no order changes |
| `payment_intent.succeeded` with an amount different from our order | Not paid; `Mismatch` and alert (`domains/payments-egypt/gateway-checkout.md`) |
| Connected account event whose account id belongs to another tenant's connection | The tenant comes from our stored mapping; a mismatch with metadata is an anomaly, no state change |
| `429` `lock_timeout` while two jobs update one subscription | Retried with backoff; writes for one subscription id go through one queue key |
| Data at 100×: 5,000 checkouts in 10 minutes of a flash sale | About 8 creates/s, under the 25/s endpoint limit; a token bucket of 20/s per account queues the rest; webhook handler stays one insert and one enqueue |
| Data at 100×: reconciliation of 300k balance transactions per month | Paged by `created` per day with `limit` 100, loaded into `SettlementLines` in batches, one set-based match per day |
| Twice / parallel: the customer double-clicks Pay | The attempt row (locked by order) is reused and the same idempotency key is sent: one PaymentIntent, one charge |

## Example — Standard, Bun + Drizzle

```ts
export async function CreateStripeIntent(Conn: TConnection, Attempt: TPaymentAttempt) {
  const Stripe = StripeClientFor(Conn)
  const Intent = await Stripe.paymentIntents.create({
    amount: Number(Attempt.AmountMinor),
    currency: Attempt.Currency.toLowerCase(),
    automatic_payment_methods: { enabled: true },
    metadata: { TenantId: Attempt.TenantId, OrderId: Attempt.OrderId, AttemptId: Attempt.Id, MerchantOrderId: Attempt.MerchantOrderId },
  }, { idempotencyKey: `pi-${Attempt.Id}` })
  await db.update(PaymentAttempts).set({ ProviderOrderId: Intent.id })
    .where(and(eq(PaymentAttempts.Id, Attempt.Id), eq(PaymentAttempts.TenantId, Attempt.TenantId), isNull(PaymentAttempts.ProviderOrderId)))
  return Intent.client_secret
}

export async function ApplyStripeEvent(TenantId: string, WebhookId: string) {
  const Hook = await LoadProcessedWebhook(TenantId, WebhookId)
  if (!Hook.Type.startsWith("payment_intent.")) return "NotHandledHere"
  const Conn = await LoadConnection(TenantId, Hook.ConnectionId)
  const Intent = await StripeClientFor(Conn).paymentIntents.retrieve(Hook.ObjectId)
  if (Intent.status !== "succeeded" && Intent.status !== "canceled") return "StillPending"
  return ApplyPaymentResult({
    TenantId, MerchantOrderId: Intent.metadata.MerchantOrderId, TransactionId: Intent.id,
    Success: Intent.status === "succeeded", AmountMinor: BigInt(Intent.amount_received), Currency: Intent.currency.toUpperCase(),
  }, new Date())
}
```

`Number(Attempt.AmountMinor)` is safe only because the attempt amount is validated below Stripe's maximum charge at the edge; the SDK takes a JS number. `StripeClientFor` builds the SDK client with the connection's secret key, pinned `apiVersion`, `maxNetworkRetries: 2` and a timeout; it is cached per connection, and its error mapper turns Stripe's idempotency-key mismatch error into `409 PAYMENT_ATTEMPT_STALE` and auth errors into `NeedsAttention` on the connection. The webhook route verifies with `stripe.webhooks.constructEventAsync(Raw, Header, Secret)` and stores `event.id`, the type and `data.object.id` (`ObjectId`). `ApplyPaymentResult` is the guarded transition of `domains/payments-egypt/gateway-checkout.md` and looks the attempt up by `(TenantId, MerchantOrderId)`, so `metadata.MerchantOrderId` (trusted only because we just read it from Stripe with our own key) must be the attempt's `MerchantOrderId`, not its row id. A declined card leaves the PaymentIntent in `requires_payment_method` (the customer may retry on it), so only `succeeded` and `canceled` are final here; `processing` and `requires_action` stay `Pending`. Charge, refund and dispute events go to their own handlers.

Other stacks: every official Stripe SDK takes an idempotency key per request and verifies webhooks with the same three inputs.

## Verify

- [ ] `[M]` A webhook with a body changed by one byte, or a timestamp 10 minutes old, returns 401.
- [ ] `[M]` Two parallel "pay" requests for one order create one PaymentIntent in the Stripe sandbox.
- [ ] `[S]` Events delivered in reverse order leave the order in the state Stripe reports now.
- [ ] `[S]` A stubbed `429` with `Stripe-Rate-Limited-Reason: endpoint-rate` is retried with backoff, not surfaced as a failed payment.
- [ ] `[A]` A month of balance transactions matches `PaymentAttempts` with zero unexplained lines.

## Pitfalls

- **A fresh random idempotency key per HTTP retry** → duplicate charges on timeouts → key derived from our attempt id.
- **Trusting `data.object` from an old snapshot** → acting on stale status → retrieve before money changes.
- **Polling PaymentIntents every few seconds** → read allocation exhausted, `429`s → webhooks plus one late inquiry.
- **Verifying only the first `v1`** → failures during secret rotation → check every `v1`.

## Related

`domains/payments-egypt/gateway-checkout.md` · `domains/payments-egypt/gateway-refunds-voids.md` · `security/incoming-webhook-verification.md` · `backend/reliability/idempotency.md` · `domains/fintech/reconciliation.md` · `domains/fintech/chargebacks.md` · `integrations/per-tenant-connections-credentials.md`
