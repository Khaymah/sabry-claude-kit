# Meta Conversions API (server events)

- **Situation:** "send purchases to Facebook from the server", Meta Conversions API (CAPI) next to the pixel, ad blockers and iOS hiding conversions, "the purchases are counted twice in Ads Manager", Event Match Quality is low, COD orders confirmed days later, a client's own pixel per tenant.
- **Skip when:** the client only runs the browser pixel and accepts its loss, or a platform the store runs on (Shopify, a tag-manager server container the client already pays for) sends CAPI for it. Browser-side tracking and consent: `frontend/analytics-tracking-client.md`.
- **Decision:** a conversion is sent from our business data, never from client events: the transaction that marks the order paid writes a `ConversionDeliveries` row (already hashed user data, deterministic `event_id`) through the Outbox, and a per-connection job sends batches to the pixel's `/events` edge, retrying only transient failures until the event is older than Meta accepts; the browser pixel uses the same `event_id`, so Meta keeps one copy. Names and the send moment are defaults when the project has none; consent, hashing before storage and the deterministic id are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One pixel, `Purchase` only, hashed email and phone, deterministic `event_id` |
| Standard | Per-tenant pixels, browser dedup, `fbp`/`fbc`/IP/user agent captured at checkout, batching, consent gate |
| Advanced | Lead and CRM-stage events, offline or physical-store sales, match-quality monitoring per tenant |

## Rules

### Minimum — always, never cut

- Send only for visitors whose marketing consent allows it, as recorded at checkout (`security/privacy-law-egypt.md`); no consent → no row.
- `event_id` is derived from our record (`Purchase:<OrderId>`), never random per attempt; the pixel in the browser fires with the same value as `eventID`. Meta keeps the first event received with the same `event_name` and `event_id` and discards repeats received within 48 hours of it (Meta's deduplication docs).
- Hash before storing: `em` is SHA-256 hex of the trimmed, lower-cased email; `ph` is SHA-256 of the digits only with the country code and no `+` or leading zeros (`NormalizePhone` → `+201012345678` → `201012345678`); `external_id` (our customer id) hashed too. `client_ip_address`, `client_user_agent`, `fbp` and `fbc` are sent unhashed, per Meta's customer information parameters.
- `value` is our minor units converted once with the currency exponent (`backend/data/money.md`): `125050` EGP → `1250.50`; `currency` is the ISO code of the order.
- `event_time` is Unix seconds of the business moment; Meta rejects the whole request if any event in it is older than 7 days (62 days for physical-store events), so the sender drops expired rows before batching and marks them `Expired`.
- The access token is a connection secret (`integrations/per-tenant-connections-credentials.md`), sent as the `access_token` parameter in the POST body (Graph accepts it there as well as in the query string) and never in a URL that a proxy or logger can record.
- `test_event_code` is set only on `Sandbox` connections; a `Live` connection never sends it (those events are still counted).

### Standard — adds

- At checkout, store on the order what the server can know only then: `fbp` and `fbc` cookies (or `fbc` built from the `fbclid` query parameter as `fb.1.<ms>.<fbclid>`), IP and user agent. They are personal data with the order's retention.
- `ConversionDeliveries (Id, TenantId, ConnectionId, Platform, EventName, EventId, OccurredAt, Payload jsonb, Status, Attempts, NextAttemptAt, LastErrorCode, ProviderTraceId, SentAt)` unique `(TenantId, ConnectionId, Platform, EventId)`; `Payload` holds only hashed or allowed fields. The same table serves GA4 and TikTok (`integrations/ga4-server-events.md`, `integrations/tiktok-ads-events.md`).
- The row is written in the same transaction as the business change with `Enqueue(Tx, TenantId, "Conversions.Send", { ConnectionId }, ...)`; the call happens after commit.
- The sender takes up to 500 due rows per connection (`FOR UPDATE SKIP LOCKED`), posts them as one `data` array (Meta accepts up to 1,000), and stores `events_received` and `fbtrace_id`.
- Response handling: `2xx` → `Sent`; a `4xx` for an invalid parameter → Meta still keeps the valid events that carry an `event_id`, so the sender re-sends the batch once without the rows the error names (or split in halves once when it names none), and the bad rows become `Failed` with the code, never retried; auth errors → connection `NeedsAttention`; `429`/`5xx`/timeout → retry with backoff (`quality/reliability/timeouts-retries.md`). Re-sending a whole batch is safe because every row keeps its `event_id`.
- COD stores: the send moment is a tenant setting (`OnConfirmed` default, or `OnDelivered`); delivery later than 7 days after `event_time` becomes `Expired`, so `OnDelivered` uses the delivery time as `event_time`.
- Refunds and cancellations are not retracted at Meta; they stay in our own reports.

### Advanced — adds

- `Lead` and CRM-stage events (`action_source = "system_generated"`) for lead ads optimisation (`integrations/facebook-lead-ads.md`).
- Physical-store sales from the POS uploaded with `action_source = "physical_store"` inside Meta's 62-day window.
- Per-tenant dashboard: sent, failed, expired, share of events with `em`, `ph`, `fbp`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Visitor declined marketing consent, then paid | No `ConversionDeliveries` row; the pixel did not load either |
| Browser pixel and server both report the purchase | Same `event_name` and `event_id`: Meta keeps one |
| Payment webhook redelivered, order marked paid twice in parallel | Unique `(TenantId, ConnectionId, Platform, EventId)` with `ON CONFLICT DO NOTHING`: one row, one send; the extra `Conversions.Send` job finds nothing due |
| COD order confirmed on day 1, delivered on day 9, tenant sends `OnDelivered` with `event_time` = order time | Older than 7 days → row `Expired`, never sent; the setting help explains the choice |
| One event in a batch of 500 has an invalid parameter | Meta returns an error but keeps the valid events with an `event_id`; the sender re-sends once without that row (repeats are dropped by `event_id`); the row is `Failed` with the code, no infinite retry |
| Token revoked by the client's business admin | Auth error → connection `NeedsAttention`, rows wait; after reconnect they send if still inside 7 days |
| Phone stored as `01012345678` | Hashed from `201012345678`; a hash of the local form would never match |
| Cross-tenant: a job payload names tenant B's `ConnectionId` with tenant A | Connection lookup with A's tenant → `404 CONNECTION_NOT_FOUND`; nothing sent |
| Data at 100×: 50,000 paid orders a day across 300 tenants | One batch per connection per run from index `(Status, ConnectionId, NextAttemptAt)`; at most 1,000 events per request; send concurrency per provider capped |
| Twice / parallel: two sender jobs for the same connection | `FOR UPDATE SKIP LOCKED` gives each row to one job; a duplicate send would still be deduped by `event_id` |

## Example — Standard, Bun + Drizzle

```ts
const Sha256 = (V: string) => createHash("sha256").update(V).digest("hex")

export function MinorToDecimalString(Minor: bigint, Currency: string) {
  const Exp = CURRENCY_EXPONENT[Currency]
  if (Exp === undefined) throw new AppError("MONEY_CURRENCY_UNSUPPORTED", 400)
  const Digits = (Minor < 0n ? -Minor : Minor).toString().padStart(Exp + 1, "0")
  const Body = Exp === 0 ? Digits : `${Digits.slice(0, -Exp)}.${Digits.slice(-Exp)}`
  return Minor < 0n ? `-${Body}` : Body
}

export function MetaUserData(O: TOrderForConversion) {
  return {
    em: O.Email ? [Sha256(O.Email.trim().toLowerCase())] : undefined,
    ph: O.Phone ? [Sha256(O.Phone.replace(/\D/g, "").replace(/^0+/, ""))] : undefined,
    external_id: [Sha256(O.CustomerId)],
    client_ip_address: O.ClientIp ?? undefined,
    client_user_agent: O.UserAgent ?? undefined,
    fbp: O.Fbp ?? undefined,
    fbc: O.Fbc ?? undefined,
  }
}

export async function QueuePurchase(Tx: TTx, O: TOrderForConversion, ConnectionId: string) {
  const EventId = `Purchase:${O.Id}`
  await Tx.insert(ConversionDeliveries).values({
    Id: uuidv7(), TenantId: O.TenantId, ConnectionId, Platform: "MetaCapi", EventName: "Purchase", EventId, OccurredAt: O.PaidAt, Status: "Pending",
    Payload: {
      event_name: "Purchase", event_time: Math.floor(O.PaidAt.getTime() / 1000), event_id: EventId, action_source: "website",
      event_source_url: O.CheckoutUrl, user_data: MetaUserData(O),
      custom_data: { currency: O.Currency, value: MinorToDecimalString(O.TotalMinor, O.Currency) },
    },
  }).onConflictDoNothing()
  await Enqueue(Tx, O.TenantId, "Conversions.Send", { ConnectionId }, `conv:${ConnectionId}`)
}
```

`O.Phone` is the stored E.164 value from `NormalizePhone`. `MinorToDecimalString` (the one formatter GA4, TikTok and bank files reuse) reads `CURRENCY_EXPONENT` of `backend/data/money.md`: `125050n` EGP → `"1250.50"`, `5n` → `"0.05"`; the sender converts it with `Number()` only when building the JSON body, never for arithmetic. The sender job loads the connection with the payload's `TenantId`, posts to `https://graph.facebook.com/<version>/<PixelId>/events` with `{ data, access_token }` through `OutboundFetch`, and the Graph version is one adapter setting.

Other stacks: Meta's Business SDKs hash the fields for you; the deterministic id, consent gate and outbox stay ours.

## Verify

- [ ] `[M]` Checkout without consent writes no `ConversionDeliveries` row.
- [ ] `[M]` The stored payload contains no plain email or phone (`grep` the JSON for `@` returns nothing).
- [ ] `[S]` A test purchase in the sandbox connection appears once in Events Manager's test events, with browser and server deduplicated.
- [ ] `[S]` A row with `OccurredAt` 8 days ago is marked `Expired` and never posted.
- [ ] `[A]` Share of events with `em` or `ph` per tenant is shown and alerts below the tenant's threshold.

## Pitfalls

- **Random `event_id` per send** → every retry and the pixel count as new purchases → id from the order.
- **Hashing the local phone format** → no match → digits with country code, no leading zeros.
- **Sending refunds as negative purchases** → corrupt reporting → keep refunds in our reports.
- **Token in the request URL with URL logging on** → the token sits in access logs → body parameter, URL never logged.

## Related

`frontend/analytics-tracking-client.md` · `backend/reporting/event-tracking.md` · `security/privacy-law-egypt.md` · `backend/data/money.md` · `architecture/events-side-effects.md` · `integrations/per-tenant-connections-credentials.md`
