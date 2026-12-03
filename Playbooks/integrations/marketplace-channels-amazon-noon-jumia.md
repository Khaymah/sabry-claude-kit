# Marketplace channels (Amazon, noon, Jumia)

- **Situation:** selling the same catalogue on Amazon.eg, noon and Jumia from our system, "the stock should update on all marketplaces", the last unit sold twice, importing marketplace orders, confirming shipment before the deadline, listings rejected for missing attributes, marketplace payouts net of commission that do not match our sales, fulfilled-by-marketplace stock (FBA, FBN, Jumia's own warehouses).
- **Skip when:** the client manages each marketplace by hand in its seller portal, or a multichannel tool they already pay for owns listings and orders (then sync with that tool). Our own store platforms: `integrations/shopify-sync.md`, `integrations/woocommerce-sync.md`; we run the marketplace ourselves: `domains/marketplace/multi-vendor-orders.md`.
- **Decision:** our inventory is the only stock truth; each marketplace account is a `Connections` row, each product on it a `ChannelListings` row, and we push an absolute available quantity per listing (stock minus reservations minus a per-channel buffer), coalesced so only the latest value is sent, at the marketplace's rate; orders are pulled by a watermark with overlap (plus notifications where offered), upserted by `(ConnectionId, ChannelOrderId)` and reserve stock in the same transaction; settlement reports are reconciled line by line. API shapes differ per marketplace and change: each adapter follows that marketplace's current seller API docs. Names and buffers are defaults when the project has none; the one stock truth, idempotent order import and the tenant from the connection are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One marketplace, a few hundred SKUs: listing map, absolute stock push, order import with dedupe |
| Standard | Two or more marketplaces: buffers, coalesced pushes, rate limits, shipment confirmation SLAs, settlement reconciliation |
| Advanced | Thousands of SKUs, fulfilled-by-marketplace stock, per-channel pricing rules, listing content feeds per category |

## Rules

### Minimum — always, never cut

- `ChannelListings (TenantId, ConnectionId, VariantId, ChannelSku, ChannelItemId, Status, PriceMinor, Currency, PublishedQty, DesiredVersion, PushedVersion, LastErrorCode)` unique `(TenantId, ConnectionId, ChannelSku)` and `(TenantId, ConnectionId, VariantId)`; `ChannelItemId` is the marketplace's id (ASIN on Amazon, the marketplace SKU on noon and Jumia), stored as text.
- Push absolute quantities, never deltas: a lost or repeated "−1" corrupts the marketplace's stock, while "set to 7" is safe to repeat.
- Available to a channel = on hand − reserved − the channel's buffer (default 1 unit, or a percentage the owner sets), never below zero (`domains/inventory/reservations.md`).
- Orders: `ChannelOrders` unique `(TenantId, ConnectionId, ChannelOrderId)`; import upserts, and the first insert reserves stock for its lines in the same transaction. The same order seen by a notification and by the poller is one order.
- Marketplace statuses map through an explicit table per marketplace; an unknown status is quarantined (`architecture/anti-corruption-layer.md`), never mapped to "new".
- Amounts arrive as decimal strings in the marketplace's currency and convert once in the adapter (`backend/data/money.md`); the order stores item price, shipping, and the marketplace's discounts as sent.
- Seller credentials and tokens are the connection's secrets (`integrations/per-tenant-connections-credentials.md`); Amazon's SP-API uses Login with Amazon refresh tokens exchanged for short-lived access tokens, refreshed under the connection's lease.

### Standard — adds

- Stock changes bump `DesiredVersion` on affected listings in the inventory transaction (one Outbox row per connection with a `SingletonKey`); the pusher reads the current available quantity at send time, sends it, and sets `PushedVersion` only if it is still the version it read, so a burst of 50 sales becomes one or two pushes.
- Rate limits are per marketplace and per operation (Amazon publishes token-bucket limits per operation and returns the current limit in a response header; noon and Jumia publish their own): throttle per connection with `integrations/provider-quotas.md`, prefer bulk feeds or batch endpoints for more than a few dozen SKUs.
- Listing content and price changes go through the marketplace's asynchronous feed or listing endpoints: store the submission id, poll its result, and record per-SKU errors on `ChannelListings` (missing category attribute, image rejected, price outside the allowed range).
- Order poller per connection every 5–15 minutes by "last updated after" the watermark minus 30 minutes of overlap; the watermark moves only after the page's upserts commit.
- Shipment: confirm shipment with carrier and tracking number before the marketplace's handling deadline, from a job after our shipment commits; overdue confirmations alert hours before the deadline.
- Cancellations from the marketplace release the reservation once (conditional status update); a cancellation after we shipped alerts operations instead of releasing stock.
- Buyer personal data follows the marketplace's data policy (Amazon restricts and time-limits access to buyer address and name, through Restricted Data Tokens): store only what fulfilment needs and delete or mask it after the period the policy states.
- Settlement: import each settlement report into `SettlementLines` with commission, fees and shipping charges per order item, and reconcile against our orders (`domains/fintech/reconciliation.md`); the marketplace's fees are expenses, never deducted from our order totals.

### Advanced — adds

- Fulfilled-by-marketplace stock (FBA, FBN, Jumia's warehouses) is a separate warehouse location per connection fed by the marketplace's inventory report; it is never offered to other channels.
- Per-channel price rules (commission uplift, rounding to `.99`), with the marketplace's price floor and the owner's minimum margin checked before pushing.
- Listing content in Arabic and English per category template, validated against the category's required attributes before submission.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Last unit bought on noon and on Amazon within the same minute | Both orders import; the first reservation takes the unit, the second order is flagged `OutOfStock` for a person to cancel or source; the buffer exists to make this rare |
| 50 sales of one SKU in a minute across channels | Coalesced: each connection gets one or two absolute pushes carrying the latest available quantity |
| Order arrives by notification and by the poller at the same time | Unique `(TenantId, ConnectionId, ChannelOrderId)`: one order, one reservation |
| Marketplace returns status `PendingAvailability` we never mapped | Order quarantined with the raw status; staff map it; no stock change until mapped |
| Feed result: 30 of 2,000 price updates rejected | Those 30 listings show the marketplace's error; the rest are `PushedVersion` current |
| Marketplace cancels an order after we handed it to the carrier | Operations alert to intercept or process as a return; stock not released automatically |
| Settlement pays 4,320.15 EGP for orders we recorded as 5,000.00 | Commission, fees and shipping lines explain the difference; an unexplained remainder is `Mismatched` |
| Cross-tenant: two tenants are both sellers with the same `ChannelOrderId` format | Keys include `ConnectionId` and the tenant; an import job only writes into its connection's tenant |
| Data at 100×: 60,000 SKUs on three marketplaces after a stock count | Bulk feed per connection (thousands of SKUs per submission) instead of 180,000 single calls, built from one set-based query of available quantities; due listings found through the partial index `(TenantId, ConnectionId) WHERE "PushedVersion" < "DesiredVersion"`, 2,000 per run |
| Twice / parallel: two pusher jobs for the same connection | `SingletonKey` on a `stately` queue plus the version check: an older read never overwrites a newer quantity |

## Example — Standard, Bun + Drizzle

```ts
export async function PushStock(TenantId: string, ConnectionId: string, Channel: TChannelPort) {
  const Due = await db.execute<{ Id: string; ChannelSku: string; DesiredVersion: number; Available: number }>(sql`
    SELECT L."Id", L."ChannelSku", L."DesiredVersion",
      GREATEST(S."Quantity" - S."Reserved" - C."StockBufferUnits", 0)::int AS "Available"
    FROM "ChannelListings" L
    JOIN "ChannelSettings" C ON C."TenantId" = L."TenantId" AND C."ConnectionId" = L."ConnectionId"
    JOIN "StockLevels" S ON S."TenantId" = L."TenantId" AND S."BranchId" = C."BranchId" AND S."ProductId" = L."VariantId"
    WHERE L."TenantId" = ${TenantId} AND L."ConnectionId" = ${ConnectionId} AND L."Status" = 'Active'
      AND L."PushedVersion" < L."DesiredVersion"
    ORDER BY L."Id" LIMIT 2000`)
  if (Due.length === 0) return
  const Result = await Channel.SetQuantities(Due.map((R) => ({ Sku: R.ChannelSku, Quantity: R.Available })))
  for (const Ok of Chunk(Due.filter((R) => !Result.Failed.has(R.ChannelSku)), 500)) {
    await db.execute(sql`
      UPDATE "ChannelListings" AS L SET "PushedVersion" = V."Version", "PublishedQty" = V."Qty"
      FROM jsonb_to_recordset(${JSON.stringify(Ok.map((R) => ({ Id: R.Id, Version: R.DesiredVersion, Qty: R.Available })))}::jsonb) AS V("Id" uuid, "Version" int, "Qty" int)
      WHERE L."Id" = V."Id" AND L."TenantId" = ${TenantId} AND L."PushedVersion" < V."Version"`)
  }
}
```

`ChannelSettings` holds the connection's buffer and the branch (stock location) it sells from; `StockLevels` is keyed `(TenantId, BranchId, ProductId)` with `ProductId` holding the variant id (`domains/inventory/stock-ledger.md`). The batch update passes one JSON parameter read with `jsonb_to_recordset`, because a JS array inside `` sql`…` `` would expand into `($1, $2, …)`. `TChannelPort.SetQuantities` is the marketplace adapter: Amazon through its listings or feeds API, noon and Jumia through their seller APIs, each returning the SKUs it rejected. A listing whose `DesiredVersion` moved during the push stays due and goes in the next run.

Other stacks: the same listing table and coalescing; Amazon publishes SP-API client libraries generated from its models.

## Verify

- [ ] `[M]` Importing the same marketplace order twice reserves stock once.
- [ ] `[M]` Stock pushes are absolute: replaying a push leaves the marketplace quantity unchanged.
- [ ] `[S]` 50 sales in a minute produce at most a few pushes per connection, ending at the right quantity.
- [ ] `[S]` A settlement report reconciles to zero unexplained difference on a test week.
- [ ] `[A]` Fulfilled-by-marketplace stock never appears as available on another channel.

## Pitfalls

- **Delta stock updates** → drift after any lost or repeated call → absolute quantity.
- **Each channel holding its own stock count** → overselling → one stock truth, buffers per channel.
- **Pushing on every sale** → throttled for hours on sale days → coalesce by version.
- **Netting fees into order totals** → revenue and VAT wrong → fees as settlement lines.

## Related

`domains/inventory/reservations.md` · `domains/fintech/reconciliation.md` · `architecture/anti-corruption-layer.md` · `integrations/provider-quotas.md` · `integrations/shopify-sync.md` · `integrations/per-tenant-connections-credentials.md`
