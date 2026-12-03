# Outgoing webhooks (we call our customers)

- **Situation:** "notify our customer's system when an order is paid", tenants register a webhook URL, integrations with a client's ERP, Zapier-style triggers, "the client says they never got the webhook", a customer's endpoint down for days.
- **Skip when:** we only receive webhooks from providers (`backend/reliability/outbound-calls.md`, `backend/reliability/idempotency.md`), or a single internal consumer that can read our database or queue.
- **Decision:** each event is written to an outbox in the business transaction and fanned out to one `WebhookDeliveries` row per subscribed endpoint; a job POSTs it signed with HMAC-SHA256 over `id.timestamp.body` (Standard Webhooks headers), retries with exponential backoff for about three days, and disables an endpoint that keeps failing, with the tenant told. Header names, schedule and limits are defaults when the project has none, and the owner's or project's existing ones win; tenant isolation, SSRF checks and per-endpoint secrets are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few tenants, one or two event types |
| Standard | Customers depend on it: retries, delivery log, secret rotation, auto-disable |
| Advanced | Public integration platform: per-endpoint ordering, replay ranges, high volume |

## Rules

### Minimum — always, never cut

- Endpoints belong to a tenant; events are delivered only to endpoints of the event's tenant, filtered in the fan-out query.
- URL validated at registration and again at each delivery: `https` only, no credentials in the URL, the resolved IP is public (reject loopback, private, link-local, `169.254.169.254`), no redirects followed. Resolve at delivery time, not only at registration (DNS rebinding).
- Each endpoint has its own random secret (32 bytes), shown once at creation, stored encrypted (`security/secrets.md`).
- Headers: `webhook-id` (the event id, stable across retries), `webhook-timestamp` (Unix seconds), `webhook-signature: v1,<base64 HMAC-SHA256(secret, id + "." + timestamp + "." + body)>`. Body is the exact bytes signed.
- Delivery runs in a job with a 10 s timeout; only `2xx` is success. Never call customer URLs inside a request or a database transaction.
- The payload carries the event id, type, `CreatedAt`, the resource data as it was at the event (stored on the event, not re-read at delivery), no internal ids or secrets, and amounts as the API sends them; capped at 256 KB.

### Standard — adds

- Retry schedule with jitter: 30 s, 2 min, 10 min, 1 h, 6 h, 24 h, 24 h, 24 h (about three days); `Retry-After` from `429`/`503` is honoured within the schedule; `410 Gone` disables the endpoint at once.
- `WebhookDeliveries(Id, TenantId, EndpointId, EventId, Attempt, Status, ResponseCode, ResponseBodySnippet, DurationMs, NextAttemptAt)`, unique `(TenantId, EndpointId, EventId)`; the tenant sees the last 30 days and can resend one delivery.
- An endpoint failing every delivery for 5 days (or 100 consecutive failures) becomes `Disabled` and the tenant admin is emailed; re-enabling offers to resend the failed events of the last 3 days.
- Secret rotation: a new secret is added, both are used to sign (two `v1,` values in the header) for 24 hours, then the old one is dropped.
- Ordering is not guaranteed; the payload carries `CreatedAt` and the resource `Version` so receivers drop stale updates. Document that receivers must dedupe by `webhook-id`.
- A "send test event" button and documented verification code samples.
- Per-endpoint concurrency (default 5) so one tenant's slow endpoint cannot hold every worker.

### Advanced — adds

- Optional strict per-endpoint ordering: one in-flight delivery per endpoint, next event waits.
- Replay of a time range of events to an endpoint, rate-limited.
- Dedicated egress IPs published for customers' allow-lists.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Registered URL `https://hooks.example.com` later resolves to `10.0.0.5` | Delivery refused as `BLOCKED_ADDRESS`; logged in the delivery row; no request sent |
| URL `http://…`, `https://user:pass@…`, or `https://localhost` at registration | `400 WEBHOOK_URL_INVALID` |
| Endpoint answers `301` to another host | Treated as failure; redirects are not followed |
| Endpoint answers `200` with a 2 GB body | Only the first 1 KB is read for the snippet; the stream is cancelled |
| Endpoint answers `200` after 15 s | Timed out at 10 s → failure → retried; receivers dedupe by `webhook-id` |
| Endpoint returns `410 Gone` | Endpoint disabled immediately; tenant notified |
| Endpoint down for 6 days | Retries stop after the schedule; endpoint `Disabled` after 5 days; events kept 30 days for resend |
| "Order updated" then "Order cancelled" delivered in reverse order after a retry | Both carry `CreatedAt` and `Version`; the receiver keeps the newest |
| Tenant rotates the secret while retries are pending | Retries are signed with every active secret; the receiver verifies with either during the overlap |
| Event of tenant A with an endpoint id of tenant B (bug or forged admin call) | Fan-out joins on `TenantId`; no delivery; endpoint lookup by id is tenant-scoped (`404`) |
| Data at 100×: 1M events per day, 5k endpoints | Fan-out as one `INSERT … SELECT` per event over the tenant's active endpoints, deliveries claimed with `FOR UPDATE SKIP LOCKED` by `NextAttemptAt` through a partial index `(NextAttemptAt) WHERE Status = 'Pending'`, per-endpoint concurrency cap; delivery rows partitioned or purged after 30 days |
| Twice / parallel: the same delivery claimed by two workers, or retried after a crash post-send | `SKIP LOCKED` stops the double claim; a crash after send resends with the same `webhook-id`, which receivers dedupe |

## Example — Standard, Bun + Drizzle

```ts
export function SignWebhook(Secrets: string[], Id: string, Timestamp: number, Body: string) {
  const Payload = `${Id}.${Timestamp}.${Body}`
  return Secrets.map((S) => `v1,${createHmac("sha256", Buffer.from(S, "base64")).update(Payload).digest("base64")}`).join(" ")
}

export async function DeliverWebhook(DeliveryId: string) {
  const D = await LoadDeliveryWithEndpoint(DeliveryId)
  if (!D || D.Status !== "Pending" || D.Endpoint.Status !== "Active") return
  const Address = await ResolvePublicAddress(D.Endpoint.Url)
  if (!Address) return RecordAttempt(D, { Ok: false, Code: "BLOCKED_ADDRESS" })
  const Body = JSON.stringify(D.Event.Payload)
  const Timestamp = Math.floor(Date.now() / 1000)
  const Started = performance.now()
  try {
    const Res = await fetch(D.Endpoint.Url, {
      method: "POST",
      redirect: "manual",
      proxy: Env.WebhookEgressProxy,
      signal: AbortSignal.timeout(10_000),
      headers: {
        "content-type": "application/json",
        "webhook-id": D.EventId,
        "webhook-timestamp": String(Timestamp),
        "webhook-signature": SignWebhook(await ActiveSecrets(D.Endpoint.Id), D.EventId, Timestamp, Body),
      },
      body: Body,
    })
    const Snippet = await ReadCapped(Res, 1024)
    await RecordAttempt(D, { Ok: Res.status >= 200 && Res.status < 300, Status: Res.status, Snippet, Gone: Res.status === 410, RetryAfter: Res.headers.get("retry-after"), Ms: performance.now() - Started })
  } catch (Err) {
    await RecordAttempt(D, { Ok: false, Code: "NETWORK_ERROR", Ms: performance.now() - Started })
  }
}
```

`ResolvePublicAddress` resolves the host and rejects private ranges as an early, logged refusal; the request itself goes through an egress proxy that enforces the same public-only rule on the address it connects to, because a second lookup by `fetch` can differ (on Node, an undici `Agent` with a `connect.lookup` pinned to `Address` does the same). `ReadCapped` reads at most 1 KB of the response and cancels the rest, so a receiver streaming gigabytes cannot exhaust worker memory. `RecordAttempt` sets `NextAttemptAt` from the schedule, increments the endpoint's failure streak and disables it at the threshold, all in one transaction.

Other stacks: Svix or Hookdeck as a managed sender when webhooks are a product feature; the same headers keep the receiver code identical.

## Verify

- [ ] `[M]` A receiver using the documented algorithm verifies our signature; a changed body fails.
- [ ] `[M]` An endpoint resolving to `127.0.0.1` or `169.254.169.254` is never called.
- [ ] `[M]` Tenant B's endpoint never receives tenant A's event.
- [ ] `[S]` A 500 endpoint gets the scheduled retries with the same `webhook-id`, then the endpoint is disabled and the admin emailed.
- [ ] `[S]` During rotation both secrets verify.
- [ ] `[A]` Strict ordering mode delivers events of one endpoint in `CreatedAt` order.

## Pitfalls

- **Calling the customer URL inside the request** → our API slows to their speed, events lost on failure → outbox and job.
- **Validating the URL only at registration** → SSRF through DNS rebinding → check the resolved address on every delivery.
- **New event id per retry** → receivers process duplicates → stable `webhook-id`.
- **Retrying forever** → queue full of dead endpoints → schedule, then disable.

## Related

`architecture/events-side-effects.md` · `backend/reliability/background-jobs.md` · `backend/reliability/retries-dead-letters.md` · `backend/auth/api-keys.md` · `security/secrets.md` · `quality/reliability/timeouts-retries.md`
