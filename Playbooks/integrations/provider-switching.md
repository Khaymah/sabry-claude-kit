# Switching providers (gateway, SMS, shipping, email)

- **Situation:** "we're moving from Paymob to Kashier", "change the SMS provider, the current one is expensive", a new shipping company for some governorates, two providers side by side for a while, "what happens to refunds of payments made on the old gateway", saved cards and subscriptions on the old provider, rolling back when the new one misbehaves.
- **Skip when:** automatic failover during an outage of one provider (`quality/reliability/dependency-outage.md`); moving hosting providers (`devops/provider-migration.md`); the first integration of a capability (`backend/reliability/outbound-calls.md`).
- **Decision:** both providers sit behind the same port, and a dated routing rule (per capability, per tenant, optionally per share of traffic) decides which connection new work uses; everything already created stays with the provider that created it for its whole life (refunds, voids, tracking, status webhooks, disputes), because every record stores its `ConnectionId`; the old connection is retired only after its last open object is final and its dispute and report windows have passed. Shares and windows are defaults when the project has none; the owner's switch date and the contracts' terms win; the stored connection per record and no silent re-routing of in-flight money are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One capability, one switch date: new port adapter, routing setting, old records keep their connection |
| Standard | Gradual rollout per tenant or percentage, saved tokens and subscriptions plan, retire checklist, side-by-side reconciliation |
| Advanced | Permanent multi-provider routing (by cost, governorate or success rate), automatic rollback on error-rate thresholds |

## Rules

### Minimum — always, never cut

- Every provider-created record (payment, refund, shipment, message, saved card, subscription) stores `ConnectionId` and `Provider` at creation; follow-up actions load the connection from the record, never "the current provider".
- New work is routed by `ProviderRoutes (TenantId NULL, Capability, ConnectionId, EffectiveFrom, Percent, Priority, CreatedAt)`, read through one function `RouteFor(TenantId, Capability, Key)`; a tenant row overrides the global one, and the effective date is checked against server time, not set by a deploy.
- Money already in flight stays put: a payment pending on the old gateway is confirmed, refunded or voided only there; a checkout started before the switch finishes on the provider it started on.
- The old provider's webhook route and secrets stay active until the retire checklist passes; late events (refunds, chargebacks, delivery updates) still verify and process.
- Amount, currency and status mapping of the new adapter is tested against the same port contract tests as the old one (`quality/testability/mocking-providers.md`), and live-tested with the go-live checklist of `integrations/provider-sandbox-testing.md` before any traffic.

### Standard — adds

- Gradual rollout: route by a stable hash of a key (tenant id, or order id for per-order splits) so the same customer or order always lands on the same provider; start with internal tenants, then a share, then all. Never split one multi-step flow (create intention, then pay) across providers.
- Rollback is flipping the route back with a new dated row; records created on the new provider stay there and keep working.
- Saved cards and tokens do not move between gateways unless both providers run a supported token migration (usually through their PCI-compliant process); otherwise customers re-enter cards at their next purchase, and recurring subscriptions stay on the old gateway until each renews with a new card or the owner sets a cut-off with notices (`domains/payments-egypt/saved-cards-tokenization.md`, `domains/billing/subscriptions.md`).
- Messaging switches carry sender ids and templates: the new SMS sender name or WhatsApp templates are approved before the route moves (`domains/messaging/sms.md`, `domains/messaging/whatsapp.md`); OTPs may fall back to the old provider for a defined period.
- Shipping switches keep tracking pages working for old shipments by reading each shipment's own carrier; labels already printed are never re-booked silently.
- Reconciliation runs per connection, so both providers' reports are matched during and after the switch (`domains/fintech/reconciliation.md`); fee and settlement differences between providers are reported, not mixed.
- Retire checklist for the old connection: no open payments, refunds, shipments or subscriptions on it; the chargeback or dispute window passed (default 180 days for cards, confirm with the contract); final settlement reconciled; data export from the provider's dashboard kept; then credentials wiped and status `Disconnected` (`integrations/per-tenant-connections-credentials.md`).

### Advanced — adds

- Permanent routing rules by attribute (governorate for couriers, destination country for SMS, card brand for gateways) and by measured success rate or cost, recalculated daily, with a floor share kept on each provider so both stay warm.
- Automatic rollback when the new route's error rate exceeds the old one's by a stated margin for 10 minutes, with an alert to the owner.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer asks for a refund of a payment made on the old gateway two weeks after the switch | Refund loads the payment's connection and goes to the old gateway; the new one is never called |
| Old gateway sends a chargeback notice 3 months after the switch | Webhook route and secret still active; event verified and processed |
| Checkout started at 23:58 on the old provider; the switch is effective 00:00 | The checkout completes on the old provider; the route is read once at checkout start and stored on the order |
| Rollout at 10% by order id: one customer's two orders | Each order is routed by its own id, consistently; a per-customer split uses the customer id as key instead |
| New provider declines far more cards on day one | Route flipped back by a new dated row; payments made on the new provider stay refundable there |
| Subscription renewal for a card saved on the old gateway | Charged on the old gateway until the card is replaced or the owner's cut-off; never attempted on the new one with an unknown token |
| Cross-tenant: tenant admin creates a route for capability `Payments` pointing at another tenant's connection | Connection lookup with the tenant filter → `404 CONNECTION_NOT_FOUND`; route not saved |
| Old credentials deleted before the last refund | Prevented by the retire checklist query (open objects per connection); if it happens, refunds fail with `CONNECTION_NOT_ACTIVE` and alert |
| Data at 100×: switching 1,500 tenants over a month | Routes written in batches per wave; `RouteFor` reads a cached snapshot of routes refreshed on change; no per-request query of the routes table |
| Twice / parallel: two admins change the route for the same tenant and capability at once | Each save inserts its own group; the read takes only the latest group by `(EffectiveFrom, CreatedAt)`, so the two groups never mix into 200%; both changes are audited |

## Example — Standard, Bun + Drizzle

```ts
export function RouteFor(Routes: TRouteSnapshot, TenantId: string, Capability: string, Key: string, Now = new Date()) {
  const Due = (Scope: string) => (Routes.get(`${Scope}:${Capability}`) ?? []).filter((R) => R.EffectiveFrom <= Now)
  const Candidates = Due(TenantId).length > 0 ? Due(TenantId) : Due("*")
  if (Candidates.length === 0) throw new AppError("PROVIDER_ROUTE_MISSING", 503)
  const Newer = (A: TRoute, B: TRoute) => +B.EffectiveFrom > +A.EffectiveFrom || (+B.EffectiveFrom === +A.EffectiveFrom && +B.CreatedAt > +A.CreatedAt)
  const Top = Candidates.reduce((A, B) => (Newer(A, B) ? B : A))
  const Active = Candidates.filter((R) => +R.EffectiveFrom === +Top.EffectiveFrom && +R.CreatedAt === +Top.CreatedAt).sort((A, B) => A.Priority - B.Priority)
  const Bucket = createHash("sha256").update(`${Capability}:${Key}`).digest().readUInt32BE(0) % 100
  let Cumulative = 0
  for (const R of Active) {
    Cumulative += R.Percent
    if (Bucket < Cumulative) return R.ConnectionId
  }
  return Active[Active.length - 1].ConnectionId
}

export async function RefundPayment(TenantId: string, PaymentId: string, AmountMinor: bigint) {
  const [Payment] = await db.select({ Id: Payments.Id, ConnectionId: Payments.ConnectionId, ProviderRef: Payments.ProviderRef }).from(Payments)
    .where(and(eq(Payments.Id, PaymentId), eq(Payments.TenantId, TenantId)))
  if (!Payment) throw new AppError("PAYMENT_NOT_FOUND", 404)
  const Gateway = GatewayFor(await LoadConnectionForFollowUp(TenantId, Payment.ConnectionId))
  return Gateway.Refund(Payment.ProviderRef, AmountMinor, `refund:${PaymentId}:${AmountMinor}`)
}
```

`TRouteSnapshot` is built at boot and rebuilt on change like the settings snapshot of `backend/data/system-settings-table.md`; one save inserts its whole group in one statement, so its rows share `CreatedAt`, and their percentages sum to 100 (checked on save); a tenant's rules that are not yet effective fall back to the global ones. `LoadConnectionForFollowUp` loads the record's own connection and accepts a connection that is being retired but not yet `Disconnected`, unlike `LoadConnection` for new work. The refund's idempotency key and the refundable-amount lock are those of `domains/payments-egypt/gateway-refunds-voids.md`; this example only shows that the connection comes from the payment.

Other stacks: the same route table and stored connection per record; feature-flag services can hold the percentage, but the record must still store its connection.

## Verify

- [ ] `[M]` After switching routes, refunding an old payment calls the old adapter (stub assertion).
- [ ] `[M]` Every provider-created table has a non-null `ConnectionId`.
- [ ] `[S]` The same order id routes to the same provider across 1,000 calls during a 10% rollout.
- [ ] `[S]` The retire query lists every open object on the old connection; retirement is refused while it is non-empty.
- [ ] `[A]` A synthetic error spike on the new route triggers the automatic rollback and an alert.

## Pitfalls

- **Refunding through "the current gateway"** → refunds fail or hit the wrong account → the payment's own connection.
- **Deleting the old provider's keys on switch day** → late refunds and chargebacks cannot be handled → retire checklist.
- **Random routing per request** → one flow split across two providers → stable hash of the order or tenant.
- **Assuming saved cards move with you** → failed renewals → token migration or re-collection plan.

## Related

`quality/reliability/dependency-outage.md` · `integrations/per-tenant-connections-credentials.md` · `integrations/provider-sandbox-testing.md` · `domains/payments-egypt/gateway-refunds-voids.md` · `domains/payments-egypt/saved-cards-tokenization.md` · `domains/fintech/reconciliation.md`
