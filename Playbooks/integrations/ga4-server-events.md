# GA4 server-side events (Measurement Protocol)

- **Situation:** "send purchases to Google Analytics from the backend", GA4 Measurement Protocol, revenue in GA4 lower than in our database, COD orders confirmed later, refunds that never reach GA4, server purchases attributed to "(direct)" or "(not set)", a client's own GA4 property per tenant.
- **Skip when:** GA4 tracking stays in the browser only (`frontend/analytics-tracking-client.md`), or the client's tag-manager server container already forwards events. Our own analytics table: `backend/reporting/event-tracking.md`.
- **Decision:** GA4 server events come from our business data through the same `ConversionDeliveries` outbox as Meta CAPI (`integrations/meta-conversions-api.md`), keyed to the visitor's GA `client_id` and session captured at checkout, sent at most 25 per request inside 72 hours, and validated against the debug endpoint in tests because the production endpoint never reports errors; one event has exactly one sender (server or browser, never both). Names are defaults when the project has none; consent, no personal data in parameters and the single sender per event are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | `purchase` from the server with `transaction_id`, `client_id` from the cookie, browser purchase tag removed |
| Standard | Per-tenant properties, session attribution, `refund` events, consent signals, debug validation in CI |
| Advanced | Offline and CRM conversions, user properties, delivery and match monitoring per tenant |

## Rules

### Minimum — always, never cut

- Request shape: `POST https://www.google-analytics.com/mp/collect?measurement_id=<G-…>&api_secret=<secret>` with JSON `{ client_id, events: [{ name, params }] }`; EU collection uses the host `region1.google-analytics.com`. App streams use `firebase_app_id` and `app_instance_id` instead.
- The `api_secret` sits in the query string by Google's design: it is a connection secret (`integrations/per-tenant-connections-credentials.md`), and the outbound logger records the provider and status, never the URL.
- `client_id` is captured from the visitor's `_ga` cookie at checkout and stored on the order; a server event without the browser's `client_id` becomes a new anonymous user and loses its campaign. Parse the cookie per Google's current format; never invent a random id for a known visitor.
- Exactly one sender per event: when the server sends `purchase`, the browser tag stops sending it. GA4 has no `event_id` merge with the browser like Meta's.
- No personal data in any parameter or user property (no email, phone, name, address); `user_id` is our opaque customer id, sent only when the property uses User-ID.
- `value` is converted once from minor units (`backend/data/money.md`) with `currency`; `transaction_id` is our order number, stable across retries.

### Standard — adds

- Session attribution: capture the session id from the GA session cookie at checkout and send `session_id` and `engagement_time_msec` in the event params, so the purchase joins the visitor's session and campaign (parameter names per Google's current sending-events guide).
- Limits enforced before sending: at most 25 events per request, 25 parameters per event, body under 130 kB, event and parameter names up to 40 characters, values up to 100 characters on standard properties; longer values are cut by the mapper, never sent to be silently dropped.
- `timestamp_micros` is the business time; GA4 accepts backdating up to 72 hours (older is moved to 72 hours ago, or rejected under `ENFORCE_RECOMMENDATIONS`). Rows older than 72 hours are marked `Expired`. For joining with the browser session Google recommends arrival within 48 hours.
- Refunds and cancellations send a `refund` event with the same `transaction_id` (and items for partial refunds), from the refund's own outbox row (`domains/billing/refunds.md`).
- Consent: send only for visitors whose analytics consent allows it, and pass the ad consent signals the request supports (`consent` object) as recorded; check Google's current field names.
- The production endpoint answers `2xx` even for malformed events, so every mapper change is tested against `/debug/mp/collect`, and CI fails on any `validationMessages` entry.
- Retry only on network errors and `5xx`; since there is no idempotency key, a timed-out request may count twice: keep `transaction_id` on every purchase and check Google's current docs on whether duplicate `transaction_id`s are removed.

### Advanced — adds

- Offline conversions (phone orders, branch sales) sent with the customer's last known `client_id` or `user_id`, inside 72 hours.
- A daily comparison of GA4 purchase revenue per day (Data API) with our paid orders per tenant; a gap above the tenant's tolerance alerts.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Malformed event (parameter name with a space, 45-character name) | Production still answers `2xx`; the CI debug check fails before release; the mapper truncates or rejects at build time |
| Order placed in the app without a `_ga` cookie (ad blocker, consent declined) | Declined consent → no row; no cookie with consent → sent with `user_id` only if User-ID is on, else not sent and counted as `NoClientId` |
| COD order confirmed 4 days after checkout | Older than 72 hours → `Expired`; the tenant's send moment (`OnConfirmed` within 72 hours) is shown in settings |
| Purchase sent by both the browser tag and the server | Prevented by design: the browser tag no longer sends `purchase`; a test asserts the tag config has no purchase event |
| Partial refund of one line | `refund` with the same `transaction_id`, the refunded `value` and that item |
| `api_secret` rotated in GA4 admin | Requests still `2xx` but data stops; the daily comparison alerts; the tenant updates the secret |
| Cross-tenant: tenant A's job names tenant B's `ConnectionId` | Loaded with A's tenant → `404 CONNECTION_NOT_FOUND`; nothing sent |
| Data at 100×: 100,000 events a day for one property | One request per visitor (`client_id` is per request; up to 25 of that visitor's events), concurrency capped per connection (default 10), due rows read 500 at a time by `(Status, ConnectionId, NextAttemptAt)`; check GA4's current per-property limits before raising concurrency |
| Twice / parallel: the order-paid transaction runs twice (webhook redelivery) | Unique `(TenantId, ConnectionId, Platform, EventId)` with `ON CONFLICT DO NOTHING`: one row, one send; the extra send job finds nothing due |

## Example — Standard, Bun + Drizzle

```ts
export function Ga4Purchase(O: TOrderForConversion) {
  return {
    client_id: O.GaClientId,
    user_id: O.Ga4UserIdEnabled ? O.CustomerId : undefined,
    timestamp_micros: O.PaidAt.getTime() * 1000,
    events: [{
      name: "purchase",
      params: {
        transaction_id: O.Number,
        currency: O.Currency,
        value: Number(MinorToDecimalString(O.TotalMinor, O.Currency)),
        session_id: O.GaSessionId ?? undefined,
        engagement_time_msec: 1,
        items: O.Lines.slice(0, 200).map((L) => ({ item_id: L.Sku.slice(0, 100), item_name: L.NameEn.slice(0, 100), quantity: L.Quantity, price: Number(MinorToDecimalString(L.UnitPriceMinor, O.Currency)) })),
      },
    }],
  }
}

export async function ValidateGa4(Body: unknown, MeasurementId: string, ApiSecret: string) {
  const Url = `https://www.google-analytics.com/debug/mp/collect?measurement_id=${encodeURIComponent(MeasurementId)}&api_secret=${encodeURIComponent(ApiSecret)}`
  const Res = await OutboundFetch(Url, { Provider: "Ga4Debug", method: "POST", body: JSON.stringify(Body), TimeoutMs: 5_000, Idempotent: true })
  const Json = (await Res.json()) as { validationMessages?: { fieldPath: string; description: string; validationCode: string }[] }
  return Json.validationMessages ?? []
}
```

The sender is the one of `integrations/meta-conversions-api.md` and `MinorToDecimalString` the one of `backend/data/money.md`, with `Platform = "Ga4"`; it groups due rows per connection into requests of at most 25 events that share a `client_id` (the `client_id` is per request, so different visitors go in different requests). `ValidateGa4` runs in CI and on the "test connection" button of a `Sandbox` connection.

Other stacks: no official server SDK is needed; any HTTP client with the same mapper and debug check works.

## Verify

- [ ] `[M]` The storefront's GA tag config sends no `purchase` event once the server sends it.
- [ ] `[M]` A purchase payload contains no email, phone or name (test on the mapper output).
- [ ] `[S]` CI runs the mapper output through `/debug/mp/collect` and gets an empty `validationMessages`.
- [ ] `[S]` A test purchase appears in GA4 DebugView with the visitor's original source.
- [ ] `[A]` The daily revenue comparison flags a day with a 10% gap.

## Pitfalls

- **Random `client_id` on the server** → every purchase is a new direct user → the visitor's cookie value.
- **Trusting the `2xx`** → months of silently dropped events → debug endpoint in CI and a revenue comparison.
- **Browser and server both sending `purchase`** → doubled revenue → one sender.
- **Email as `user_id`** → personal data in GA4 → opaque id.

## Related

`integrations/meta-conversions-api.md` · `frontend/analytics-tracking-client.md` · `backend/reporting/event-tracking.md` · `backend/data/money.md` · `integrations/per-tenant-connections-credentials.md`
