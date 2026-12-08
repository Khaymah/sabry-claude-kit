# WooCommerce sync

- **Situation:** "the client's WordPress / WooCommerce store should send orders to our system", stock and prices pushed from our ERP to WooCommerce, "orders stopped coming and nobody noticed", webhooks disabled by themselves, a store behind Cloudflare or a security plugin, "the API key doesn't work on their hosting".
- **Skip when:** the store is Shopify (`integrations/shopify-sync.md`) or orders are exported by hand (`backend/files/idempotent-imports.md`). Mapping rules: `architecture/anti-corruption-layer.md`; credentials per store: `integrations/per-tenant-connections-credentials.md`.
- **Decision:** treat every WooCommerce store as an unreliable, self-hosted server: webhooks (`X-WC-Webhook-Signature`) are a fast path only, the source of truth is a poller over `/wp-json/wc/v3/orders?modified_after=…&dates_are_gmt=true` that runs every few minutes, both paths upsert through `ExternalRefs` when `date_modified_gmt` is newer, and a health job re-enables disabled webhooks and alerts. Calls to the store are serialised per connection with tight timeouts. WooCommerce facts below were checked against its REST API docs in late 2026; plugins and hosting change behaviour per store, so confirm on the client's store; names are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One store, orders into our system: poller, upsert by id, GMT dates, money parsing |
| Standard | Production or several stores: signed webhooks as fast path, webhook health job, stock and price push, per-store throttle |
| Advanced | Many stores: per-store circuit breaker, daily reconciliation of counts and totals, plugin-specific field maps |

## Rules

### Minimum — always, never cut

- HTTPS stores only: consumer key and secret go as HTTP Basic auth. A store on plain HTTP needs OAuth 1.0a signing; refuse it at connection time (`400 CONNECTION_INSECURE_STORE`) unless the owner accepts that risk in writing.
- When the host strips the `Authorization` header (some Apache/CGI setups), WooCommerce accepts `consumer_key`/`consumer_secret` as query parameters: fix the host first; if the fallback is used, the adapter redacts the query string from every log line and error.
- The poller is mandatory: `GET /wp-json/wc/v3/orders?modified_after=<watermark − 5 min>&dates_are_gmt=true&orderby=id&order=asc&per_page=100&page=N`; the watermark moves only after the page's upserts commit.
- Read `date_created_gmt` / `date_modified_gmt`, never the site-local `date_created`: the store's WordPress timezone setting may be "UTC+2" fixed or a city, and Cairo has DST again (`backend/data/time-zones.md`).
- Amounts are decimal strings (`"total": "1250.50"`) in the store's currency with its own decimal setting: parse with `ToMinor` (`backend/data/money.md`); a value with more decimals than the currency allows is quarantined in `IntegrationIssues`, never rounded.
- Upsert by `ExternalRefs (TenantId, "WooCommerce", "Order", <order id>)` only when `date_modified_gmt` is newer than the stored one; the tenant is the connection's.
- Every response is checked for `Content-Type: application/json` and a Zod shape: security plugins and Cloudflare return an HTML challenge page with status `200`, which must become `PROVIDER_BAD_RESPONSE`, not "zero orders".

### Standard — adds

- Webhooks: verify `X-WC-Webhook-Signature`, a base64 HMAC-SHA256 of the raw payload with the webhook's secret (one secret per webhook, stored in the connection), constant-time compare. `X-WC-Webhook-Topic`, `X-WC-Webhook-Resource`, `X-WC-Webhook-ID` and `X-WC-Webhook-Source` are read after verification; `Source` must match the connection's store URL.
- Deliveries run in the background through WP-Cron or the Action Scheduler, so they arrive late on quiet sites and in bursts after traffic; never assume order.
- WooCommerce disables a webhook after more than 5 consecutive failed deliveries (filter `woocommerce_max_webhook_delivery_failures`) and does not replay missed events: a health job reads `GET /webhooks` every hour, re-enables `disabled` ones it created, and the poller covers the gap.
- Dedupe key per delivery: `<webhook id>:<resource id>:<date_modified_gmt>` in `ProcessedWebhooks`; the delivery id header is not a reliable unique key across versions.
- Per-store throttle: at most 2 concurrent requests and a token bucket of a few requests per second, 10 s timeout; back off on `429`, `503` and HTML responses. The limit is the client's hosting, not WooCommerce.
- Pagination is page-based (`page`, `per_page` up to 100 on WordPress defaults, `X-WP-Total`, `X-WP-TotalPages`); pages shift when rows change mid-scan, so the overlap window plus idempotent upserts make skipped rows reappear on the next run.
- Push stock and prices with the batch endpoints (`POST /products/batch`, `/products/<id>/variations/batch`), up to 100 objects per request; variable products keep stock on the variation, not the parent.
- `stock_quantity` is written absolutely with no compare value: one system owns stock (`architecture/single-source-of-truth.md`); when ours does, ingest Woo orders first, then push, and only items whose value changed.
- Creating products from our side has no idempotency key: after a timeout look the product up by `sku` before creating again.

### Advanced — adds

- Circuit breaker per store; a store failing for an hour pauses its jobs and alerts the tenant admin once.
- Daily reconciliation: orders count and total per day (Cairo) via the reports or a full poll window, against ours.
- Per-store field map for plugin meta (`meta_data` keys from shipping or invoice plugins), edited by staff, unknown keys ignored.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Webhook disabled after a weekend outage on our side | Poller already imported the orders; health job re-enables the webhook and logs it; no order lost |
| Forged webhook to our endpoint | Signature mismatch → `401 WEBHOOK_SIGNATURE_INVALID`, nothing stored |
| Signed webhook whose `X-WC-Webhook-Source` is another tenant's store | Anomaly recorded, `200`, no data written |
| Cloudflare challenge page returned with `200` and HTML | `PROVIDER_BAD_RESPONSE`; watermark does not move; breaker counts a failure |
| `"total": "1250.5"` with store decimals 1, currency EGP | `125050` piasters; `"10.999"` is quarantined |
| Order edited in WP admin after we imported it | `date_modified_gmt` newer → poller updates it; our own fulfilment fields are not overwritten (owned by us) |
| Order modified while the poller is on page 3 | It may be skipped this run; next run's overlap window picks it up; upsert is idempotent |
| Stock push sets 10 while a Woo customer just bought 1 | The sale arrives as an order; next push sends our recomputed 9; window is minutes, accepted and documented |
| Product create times out, then retried | Lookup by `sku` finds the product created by the first call; it is linked, not duplicated |
| Store on shared hosting answers in 25 s | 10 s timeout, retry with backoff for GETs only; per-store concurrency 2 so one slow store does not block others |
| Data at 100×: 300 stores, polled every 5 minutes | One job per store per run on a queue with global concurrency 20; each poll returns only changed rows via `modified_after`; index `ExternalRefs (TenantId, System, EntityType, ExternalId)` for the batch lookup with `inArray` |
| Twice / parallel: webhook job and poller apply the same order together | Upsert with `WHERE "ExternalModifiedAt" < $new` on the unique `ExternalRefs` key: one row, the stale write is a no-op |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function VerifyWooSignature(Raw: Buffer, Header: string | undefined, Secret: string) {
  const Given = Buffer.from(Header ?? "", "base64")
  const Expected = createHmac("sha256", Secret).update(Raw).digest()
  return Given.length === Expected.length && timingSafeEqual(Given, Expected)
}

const WooOrder = z.object({
  id: z.number().int().positive(),
  status: z.string().max(40),
  currency: z.string().length(3),
  total: z.string().max(24),
  date_modified_gmt: z.string().max(32),
}).passthrough()

export async function PollWooOrders(TenantId: string, ConnectionId: string) {
  const Conn = await LoadConnection(TenantId, ConnectionId)
  const RunStartedAt = Date.now()
  const Since = new Date(Conn.Config.OrdersWatermark - 5 * 60_000).toISOString().slice(0, 19)
  let TotalPages = 1
  for (let Page = 1; Page <= TotalPages; Page++) {
    const Url = `${Conn.Config.StoreUrl}/wp-json/wc/v3/orders?modified_after=${Since}&dates_are_gmt=true&orderby=id&order=asc&per_page=100&page=${Page}`
    const Res = await OutboundFetch(Url, { Provider: "WooCommerce", method: "GET", Idempotent: true, TimeoutMs: 10_000,
      headers: { Authorization: `Basic ${btoa(`${Conn.Secrets.ConsumerKey}:${Conn.Secrets.ConsumerSecret}`)}` } })
    if (!Res.ok) throw new AppError("PROVIDER_REJECTED", 502, { Provider: "WooCommerce", Status: Res.status })
    if (!(Res.headers.get("content-type") ?? "").includes("application/json")) throw new AppError("PROVIDER_BAD_RESPONSE", 502)
    const Rows = z.array(WooOrder).max(100).safeParse(await Res.json())
    if (!Rows.success) throw new AppError("PROVIDER_BAD_RESPONSE", 502)
    await db.transaction((Tx) => UpsertWooOrders(Tx, TenantId, ConnectionId, Rows.data))
    TotalPages = Number(Res.headers.get("X-WP-TotalPages") ?? 1)
    if (!Number.isInteger(TotalPages) || TotalPages > 500) throw new AppError("WOO_BACKFILL_TOO_LARGE", 502)
  }
  await AdvanceWatermark(TenantId, ConnectionId, "OrdersWatermark", RunStartedAt)
}
```

`UpsertWooOrders` translates through `ToMinor` and the GMT date, quarantines bad rows, and upserts through `ExternalRefs` with the newer-than guard. `AdvanceWatermark` stores `RunStartedAt` (taken before the first page), not the newest row seen, so rows modified during the run are read again next time; it runs only after the last page, so a failed page leaves the watermark where it was. More than 500 changed pages (50,000 orders) in one window stops with an alert instead of advancing past rows it never read; that backfill runs by date windows. The job runs under `singletonKey = ConnectionId` on a `singleton`-policy queue so two polls of one store never overlap. A tenant types `StoreUrl`, so the adapter's transport applies the `SafeFetch` checks of `security/ssrf.md` on every call, not only when the URL is saved.

Other stacks: the official `@woocommerce/woocommerce-rest-api` client works inside the adapter; keep the HTML-response check.

## Verify

- [ ] `[M]` With webhooks off, every order created in the store in the last hour appears once after one poll.
- [ ] `[M]` An HTML `200` response fails the poll and does not advance the watermark.
- [ ] `[S]` A webhook body changed by one byte returns 401; a disabled webhook is re-enabled by the health job.
- [ ] `[S]` A product create retried after a timeout links the existing SKU instead of creating a second product.
- [ ] `[A]` Daily totals per Cairo day match the store's within 0 piasters on a test day.

## Pitfalls

- **Relying on webhooks alone** → silent loss after 6 failures, no replay → poller as the source of truth.
- **Using `date_created` (site local)** → orders shift by two or three hours across DST → `_gmt` fields.
- **`parseFloat(order.total)`** → off-by-one piasters in totals → `ToMinor` on the string.
- **Treating a 200 as success without checking the body type** → a security page reads as "no new orders" → content type plus schema.
- **SSRF through the store URL** → a tenant points the poller at internal hosts → `SafeFetch` rules on the URL.

## Related

`architecture/anti-corruption-layer.md` · `integrations/per-tenant-connections-credentials.md` · `security/incoming-webhook-verification.md` · `backend/reliability/outbound-calls.md` · `security/ssrf.md` · `domains/inventory/stock-ledger.md` · `backend/data/time-zones.md`
