# Shopify sync

- **Situation:** "Shopify orders should land in our ERP / warehouse system", "the stock on Shopify doesn't match the warehouse", a client's Shopify store connected to our app, orders missing after a busy day, the same order created twice, Shopify webhooks stopped arriving, "we got throttled".
- **Skip when:** the client only exports CSVs from Shopify by hand (`backend/files/idempotent-imports.md`). Generic mapping rules: `architecture/anti-corruption-layer.md`; credentials per store: `integrations/per-tenant-connections-credentials.md`.
- **Decision:** each store is one `Connections` row keyed by its `*.myshopify.com` domain; webhooks are signals verified with `X-Shopify-Hmac-SHA256` and deduplicated by `X-Shopify-Webhook-Id`, a job re-reads the object through the GraphQL Admin API and upserts it through `ExternalRefs` only when Shopify's `updatedAt` is newer, and a polling job by `updated_at` fills what webhooks missed. Stock goes to Shopify per location with `inventorySetQuantities` carrying an idempotency key and a compare value. Shopify headers, limits and mutation shapes below were checked in late 2026 and change quarterly: confirm them in Shopify's current docs; names are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One store, orders into our system: verified webhooks, dedupe, re-fetch, `ExternalRefs` |
| Standard | Production or several stores: polling backfill, cost-aware throttling, stock push per location, version upgrades |
| Advanced | Large catalogs or many stores: bulk operations, per-store fairness, daily count and money reconciliation |

## Rules

### Minimum — always, never cut

- Verify `X-Shopify-Hmac-SHA256`: base64 HMAC-SHA256 of the **raw** body with the app's client secret; decode the header from base64 and compare bytes with `timingSafeEqual` after a length check. Mismatch → `401`, nothing stored.
- Webhook URL per connection (`/webhooks/shopify/:ConnectionId`, subscriptions created through the Admin API per store); after verifying, `X-Shopify-Shop-Domain` must equal the connection's `ExternalAccountId`, else record an anomaly and change nothing.
- Dedupe on `X-Shopify-Webhook-Id` in `ProcessedWebhooks (Provider, ConnectionId, EventId)`. `X-Shopify-Event-Id` is shared by deliveries of one action to several subscriptions: never the dedupe key.
- Answer `200` within a second: Shopify times out at one second to connect and five seconds in total, retries 8 times over 4 hours, and deletes an API-created subscription after 8 consecutive failures. A `3xx` counts as a failure.
- Webhook payloads are hints: the job fetches the order or product by its GID and applies it only when `updatedAt` is newer than `ExternalRefs.ExternalModifiedAt`, so out-of-order and replayed deliveries cannot roll data back.
- Store Shopify ids as GIDs (`gid://shopify/Order/…`) in `ExternalRefs (TenantId, System, EntityType, ExternalId, InternalId)`; never as our primary key, never parsed as a JS `number`.
- Money comes as decimal strings (`MoneyV2.amount`): convert once with `ToMinor` using the shop currency (`backend/data/money.md`); book `shopMoney`, keep `presentmentMoney` only for display.
- The tenant is the connection's, never a field in the payload; every lookup and upsert carries `TenantId`.

### Standard — adds

- Use the GraphQL Admin API; treat the REST Admin API as legacy (check Shopify's current policy for new apps).
- Pin the API version in the URL (`/admin/api/2026-10/graphql.json`); Shopify releases quarterly, supports each version at least 12 months and silently serves the oldest supported version when yours retires: compare the response header `X-Shopify-API-Version` with the pinned one and alert on a difference.
- Throttling is by query cost per app and store: read `extensions.cost` (`requestedQueryCost`, `actualQueryCost`, `throttleStatus.currentlyAvailable`, `restoreRate`), keep a per-store token bucket below it, and back off when Shopify answers with a throttle error (check the current error code in the docs). Restore rates in late 2026: 100 points/s Standard, 200 Advanced, 1,000 Plus; one query may cost at most 1,000 points.
- Pages are at most 250 nodes, cursor-based (`pageInfo.hasNextPage`, `endCursor`); arrays stop at 25,000 objects and pagination is not a snapshot, so full scans sort by `ID` and anything larger uses a bulk operation.
- Backfill job every 15 minutes per store: query orders with `updated_at:>'<watermark minus 5 minutes>'`, sorted by `UPDATED_AT`, and upsert the same way as webhooks; the watermark advances only after the page commits.
- Stock push: one `InventoryItem` per variant and one level per `Location`; map our warehouses to locations in `ExternalRefs`. Call `inventorySetQuantities` with `@idempotent(key: …)` (required from 2026-04) and `changeFromQuantity` (the value we last read; it replaced `compareQuantity` in 2026-04); on `CHANGE_FROM_QUANTITY_STALE` re-read, re-ingest pending orders, recompute and retry once. The idempotency key is derived from our stock movement id, so a retried job never applies twice.
- `app/uninstalled` sets the connection `Disconnected`; the privacy webhooks (`customers/data_request`, `customers/redact`, `shop/redact`) are handled by `security/data-subject-requests.md`.

### Advanced — adds

- Initial import and nightly reconciliation through bulk operations (one JSONL file), not paged queries.
- Per-store fairness: one queue key per store with its own concurrency (`backend/reliability/tenant-fairness-noisy-neighbour.md`).
- Daily reconciliation: count and sum of Shopify orders per day (shop zone) against ours; differences into `IntegrationIssues`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Same delivery twice (Shopify retry after our slow answer) | Same `X-Shopify-Webhook-Id` → `ProcessedWebhooks` conflict → `200`, no second job |
| `orders/updated` arrives before `orders/create` | The job re-fetches the order by GID and upserts it; the later `create` is older by `updatedAt` and is skipped |
| Forged `orders/create` posted to our URL | HMAC mismatch → `401 WEBHOOK_SIGNATURE_INVALID`; no row, no job |
| Header in base64 compared as a hex string, or decoded length differs | Decoded per Shopify's base64 encoding; a different length is `401`, never a `RangeError` `500` |
| Valid webhook whose `X-Shopify-Shop-Domain` is another tenant's store | Anomaly recorded, `200`, no data written; the tenant is the URL's connection |
| Our endpoint down for 4 hours during a sale | Subscription may be deleted after 8 failures; the backfill poller catches the orders; a daily job re-creates missing subscriptions |
| Order total `"1250.50"` EGP, presentment in USD | `TotalMinor = 125050` from `shopMoney`; the USD figures are display only |
| Stock push while Shopify just sold one unit | `CHANGE_FROM_QUANTITY_STALE` → re-read, ingest the sale, push the recomputed value; never an absolute overwrite of a sale |
| Pinned version retired, Shopify answers on a newer one | `X-Shopify-API-Version` differs → alert; Zod parsing of the response quarantines changed shapes in `IntegrationIssues` |
| Data at 100×: 200k variants on first connect | One bulk operation and a JSONL stream, upserts in batches of 500 with one `inArray` lookup of `ExternalRefs` per batch; never 800 paged queries at 250 |
| Data at 100×: 60 order webhooks/s on a sale day | Handler does HMAC, one insert, one enqueue; jobs per store limited by the cost bucket; p95 handler time under 50 ms |
| Twice / parallel: two workers process the same order (webhook job and poller) | Upsert keyed by `ExternalRefs` unique `(TenantId, System, EntityType, ExternalId)` with `WHERE ExternalModifiedAt < new`: one order row, the older write is a no-op |

## Example — Standard, Bun + Hono + Drizzle

```ts
ShopifyRoutes.post("/webhooks/shopify/:ConnectionId", bodyLimit({ maxSize: 1024 * 1024 }), async (C) => {
  const ConnectionId = C.req.param("ConnectionId")
  if (!z.uuid().safeParse(ConnectionId).success) return C.body(null, 404)
  const Conn = await FindActiveConnection("Shopify", ConnectionId)
  if (!Conn) return C.body(null, 404)
  const Raw = Buffer.from(await C.req.arrayBuffer())
  const Given = Buffer.from(C.req.header("X-Shopify-Hmac-SHA256") ?? "", "base64")
  const Expected = createHmac("sha256", Conn.Secrets.ClientSecret).update(Raw).digest()
  if (Given.length !== Expected.length || !timingSafeEqual(Given, Expected)) throw new AppError("WEBHOOK_SIGNATURE_INVALID", 401)
  const WebhookId = z.string().min(1).max(255).safeParse(C.req.header("X-Shopify-Webhook-Id"))
  if (!WebhookId.success) return C.body(null, 200)
  const Shop = C.req.header("X-Shopify-Shop-Domain")
  const Topic = (C.req.header("X-Shopify-Topic") ?? "").slice(0, 100)
  const [Row] = await db.insert(ProcessedWebhooks)
    .values({ Provider: "Shopify", ConnectionId, TenantId: Conn.TenantId, EventId: WebhookId.data, Type: Topic, Status: Shop === Conn.ExternalAccountId ? "Received" : "Anomaly" })
    .onConflictDoNothing().returning({ Id: ProcessedWebhooks.Id })
  if (Row && Shop === Conn.ExternalAccountId) await Boss.send("Shopify.Apply", { WebhookId: Row.Id })
  return C.body(null, 200)
})

const SetQuantities = `mutation Set($input: InventorySetQuantitiesInput!, $key: String!) {
  inventorySetQuantities(input: $input) @idempotent(key: $key) { userErrors { field message code } } }`

export async function PushLevel(Conn: TConnection, Movement: { Id: string; ItemGid: string; LocationGid: string; Quantity: number; LastSeen: number }) {
  return ShopifyGraphql(Conn, SetQuantities, {
    key: `stock-${Movement.Id}`,
    input: { name: "available", reason: "correction", quantities: [{ inventoryItemId: Movement.ItemGid, locationId: Movement.LocationGid, quantity: Movement.Quantity, changeFromQuantity: Movement.LastSeen }] },
  })
}
```

`FindActiveConnection` loads and decrypts the row (`integrations/per-tenant-connections-credentials.md`); a public app uses its one client secret for every store, a custom app has one per store. `ShopifyGraphql` goes through `OutboundFetch` with the pinned version, reads `extensions.cost` into the store's bucket and maps `userErrors` codes to `PROVIDER_REJECTED` except `CHANGE_FROM_QUANTITY_STALE`, which the caller handles by re-reading as described above. `ProcessedWebhooks` here also carries a `Type` column.

Other stacks: the official `@shopify/shopify-api` library verifies webhooks the same way; keep it inside the adapter folder.

## Verify

- [ ] `[M]` A body changed by one byte returns 401; the same delivery posted twice creates one job.
- [ ] `[M]` An `orders/create` replayed after an `orders/updated` leaves the newer data in place.
- [ ] `[S]` With webhooks disabled for an hour, the backfill job creates every order from that hour once.
- [ ] `[S]` A stock push retried after a timeout applies once (same idempotency key); a compare mismatch triggers a re-read.
- [ ] `[A]` Daily reconciliation reports zero count and total difference on a test day.

## Pitfalls

- **Deduping on `X-Shopify-Event-Id` or the order id** → updates of one order are dropped, or two subscriptions collide → `X-Shopify-Webhook-Id` per delivery, `updatedAt` per object.
- **Heavy work in the webhook handler** → Shopify's 5 s timeout, retries, then the subscription is deleted → record, enqueue, `200`.
- **Pushing absolute stock without a compare value** → a sale made seconds ago is overwritten and oversold → `changeFromQuantity` plus re-read.
- **Not reading the version header** → the silent fall-forward changes shapes in production → alert on mismatch, upgrade each quarter.

## Related

`architecture/anti-corruption-layer.md` · `integrations/per-tenant-connections-credentials.md` · `security/incoming-webhook-verification.md` · `backend/reliability/outbound-calls.md` · `domains/inventory/stock-ledger.md` · `domains/commerce/product-variants-skus.md` · `backend/data/money.md`
