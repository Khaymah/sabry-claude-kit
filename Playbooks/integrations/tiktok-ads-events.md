# TikTok Events API (server events)

- **Situation:** "send purchases to TikTok Ads from the server", TikTok Events API next to the TikTok pixel, TikTok campaigns showing fewer conversions than our orders, duplicated purchases in TikTok Ads Manager, `ttclid` lost after checkout, a client's own pixel per tenant.
- **Skip when:** the client runs the browser pixel only, or a platform integration (Shopify app, the client's tag-manager server container) already sends server events. The shared outbox, consent gate and sender: `integrations/meta-conversions-api.md`.
- **Decision:** TikTok server events reuse the `ConversionDeliveries` outbox with `Platform = 'TikTok'`: one row per business event with a deterministic `event_id` shared with the browser pixel, user fields hashed by TikTok's own normalisation (which differs from Meta's), `ttclid` captured at landing and stored on the order, and a per-connection sender to the Events API `event/track` edge. Names and the send moment are defaults when the project has none; consent, hashing before storage and the deterministic id are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One pixel, `CompletePayment`/purchase event from the server, hashed email and phone, deterministic `event_id` |
| Standard | Per-tenant pixels, browser dedup, `ttclid` and `_ttp` capture, batching, consent gate, sandbox test code |
| Advanced | Offline and CRM events, lead events from TikTok lead forms, delivery monitoring per tenant |

## Rules

### Minimum — always, never cut

- Endpoint and version from one adapter setting: `https://business-api.tiktok.com/open_api/v1.3/event/track/`; the body names `event_source` (`web`, `app`, `offline`, `crm`) and `event_source_id` (the pixel code for web). Check TikTok's current Events API 2.0 reference for exact casing and required fields before go-live.
- Auth is the Events API access token generated in TikTok Events Manager, kept in the connection's `SecretsEnc` (`integrations/per-tenant-connections-credentials.md`) and sent in the request header the reference names (`Access-Token` in the Business API; confirm), never in the URL or logs.
- The standard event name comes from TikTok's list (purchase is `CompletePayment` in the pixel's standard events; confirm the current name), never a translated or free-text name, or optimisation ignores it.
- `event_id` is ours and stable (`Purchase:<OrderId>`), sent by the browser pixel and the server; TikTok records the first event received with the identical `event` and `event_id` and drops repeats within 48 hours of it; a pixel/server pair is merged when the second arrives after 5 minutes and within those 48 hours (TikTok Ads help centre, "About event deduplication").
- Hash before storing: email trimmed and lower-cased, then SHA-256; phone in E.164 (`+201012345678`, the format TikTok's partner docs show; confirm in TikTok's Events API reference whether the `+` is kept before hashing) then SHA-256, which differs from Meta's digits-only rule, so each platform has its own normaliser; `external_id` hashed. `ip`, `user_agent` and `ttclid` are not hashed.
- Consent gate as in `integrations/meta-conversions-api.md`: no marketing consent → no row.
- `value` from minor units once (`backend/data/money.md`) with `currency`; `order_id` is our order number.

### Standard — adds

- Capture `ttclid` from the landing URL's query parameter into a first-party cookie, and the `_ttp` cookie, and store both on the order at checkout with IP and user agent (personal data with the order's retention).
- Sender: due rows per connection in one `data` array (keep requests small, e.g. 100 events, until TikTok's current batch limit is confirmed), `2xx` with a success code in the body → `Sent`; TikTok can answer HTTP `200` with an error `code` in the body, so the adapter reads the body code, not only the status.
- Error mapping: auth or permission codes → connection `NeedsAttention`; invalid parameter → `Failed` with the code, no retry; rate limiting and `5xx` → backoff (`quality/reliability/timeouts-retries.md`).
- `event_time` is the business moment in Unix seconds; how far back TikTok accepts events is in its current docs: store that window as a setting and mark older rows `Expired`.
- `test_event_code` only on `Sandbox` connections, so test events never reach production reports.

### Advanced — adds

- Offline (branch or phone) sales with `event_source = offline` and the offline event set id.
- Lead and CRM-stage events for TikTok lead generation campaigns, keyed the same way as `integrations/facebook-lead-ads.md`.
- Per-tenant counts of sent, failed and expired events, with the share carrying `ttclid` or hashed contact.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Visitor declined marketing consent | No row; the pixel did not load |
| Same purchase reported by pixel and server | Same `event` and `event_id` within 48 hours: TikTok records the first received |
| Phone hashed with Meta's normaliser (`201012345678`) | No match at TikTok; per-platform normalisers, tested with a known hash for `+201012345678` |
| Response HTTP `200` with a non-zero error `code` in the body | Treated as a failure by the adapter and mapped by code; never `Sent` |
| Customer lands from a TikTok ad, browses three days, then buys | `ttclid` read from the first-party cookie set at landing and stored on the order |
| Token removed in Events Manager | Auth error code → `NeedsAttention`, one notification; rows wait and send after reconnect if still inside the window |
| Cross-tenant: a job with tenant A and tenant B's `ConnectionId` | `404 CONNECTION_NOT_FOUND`; nothing sent |
| Data at 100×: 50,000 purchases a day | Batched per connection from index `(Status, ConnectionId, NextAttemptAt)`, concurrency capped under TikTok's rate limit (`integrations/provider-quotas.md`) |
| Twice / parallel: order-paid transaction replayed | Unique `(TenantId, ConnectionId, Platform, EventId)` with `ON CONFLICT DO NOTHING`: one row, one send |

## Example — Standard, Bun

```ts
const Sha256 = (V: string) => createHash("sha256").update(V).digest("hex")

export function TikTokEvent(O: TOrderForConversion) {
  return {
    event: "CompletePayment",
    event_time: Math.floor(O.PaidAt.getTime() / 1000),
    event_id: `Purchase:${O.Id}`,
    user: {
      email: O.Email ? Sha256(O.Email.trim().toLowerCase()) : undefined,
      phone: O.Phone ? Sha256(O.Phone) : undefined,
      external_id: Sha256(O.CustomerId),
      ttclid: O.Ttclid ?? undefined,
      ttp: O.Ttp ?? undefined,
      ip: O.ClientIp ?? undefined,
      user_agent: O.UserAgent ?? undefined,
    },
    properties: { currency: O.Currency, value: Number(MinorToDecimalString(O.TotalMinor, O.Currency)), order_id: O.Number },
    page: { url: O.CheckoutUrl },
  }
}

export function ReadTikTokResult(Json: unknown) {
  const Parsed = z.object({ code: z.number(), message: z.string().max(1000) }).passthrough().safeParse(Json)
  if (!Parsed.success) throw new AppError("PROVIDER_BAD_RESPONSE", 502)
  return Parsed.data.code === 0 ? { Ok: true as const } : { Ok: false as const, Code: Parsed.data.code }
}
```

`O.Phone` is the E.164 value from `NormalizePhone`, hashed as is; `MinorToDecimalString` is the formatter of `integrations/meta-conversions-api.md`. The sender wraps rows into `{ event_source: "web", event_source_id: PixelCode, data, test_event_code? }` and maps the non-zero codes through a table checked against TikTok's current error-code list. Field names above follow TikTok's Events API 2.0 as documented by integrators; confirm each against the official reference when building the adapter.

Other stacks: TikTok's Business API SDKs wrap the same call; normalisation and ids stay ours.

## Verify

- [ ] `[M]` The phone hash for `+201012345678` equals the value from TikTok's documented normalisation, and differs from the Meta hash.
- [ ] `[M]` A purchase with consent declined writes no row.
- [ ] `[S]` A sandbox purchase with the test code appears once in TikTok Events Manager test events, browser and server deduplicated.
- [ ] `[S]` A stubbed `200` with an error code leaves the row `Failed` with that code.
- [ ] `[A]` Share of events with `ttclid` per tenant is reported.

## Pitfalls

- **One normaliser for Meta and TikTok** → one platform never matches → per-platform hashing.
- **Checking only the HTTP status** → errors inside `200` are counted as sent → read the body code.
- **`ttclid` read only on the checkout page** → lost after the first navigation → first-party cookie at landing.

## Related

`integrations/meta-conversions-api.md` · `integrations/ga4-server-events.md` · `frontend/analytics-tracking-client.md` · `domains/egypt/phone-numbers.md` · `integrations/per-tenant-connections-credentials.md`
