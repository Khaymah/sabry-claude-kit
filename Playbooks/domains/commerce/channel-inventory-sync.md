# Channel inventory sync

- **Situation:** selling the same stock on our site and on Noon, Amazon.eg, Jumia, a Facebook/Instagram shop or a second storefront; "اتباع على نون وهو خلصان عندنا", pushing quantities to marketplaces, importing their orders, a channel showing stock we no longer have, API rate limits, "the sync stopped yesterday and nobody noticed".
- **Skip when:** one channel only; or a multichannel tool (an OMS or a channel manager) owns stock and orders and we only read from it. Several of our own warehouses feeding one storefront is `domains/inventory/multi-warehouse-allocation.md`.
- **Decision:** our `StockLevels` stay the only truth; each channel receives an absolute sellable quantity (available in the warehouses linked to that channel minus a per-channel buffer, floored at 0), pushed by a job from a per-`(Connection, Variant)` dirty-version row that the stock movement transaction bumps, so bursts coalesce and a stale value never overwrites a newer one; channel orders are imported idempotently by `(ConnectionId, ExternalOrderId)` and reserve stock through the same guarded update as our checkout, and an imported order that cannot be reserved is kept and flagged, never dropped. Buffers, channel names and codes are the owner's settings.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One marketplace, a few hundred SKUs, quantities pushed every few minutes |
| Standard | Two or more channels, order import by webhook or polling, buffers, daily drift check |
| Advanced | Thousands of SKUs per channel, flash-sale traffic, per-channel allocation (reserved pools per channel) |

## Rules

### Minimum — always, never cut

- Push absolute quantities read at send time, never deltas and never the value captured when the job was queued; a lost or repeated push is then harmless.
- Pushed quantity = `max(0, Σ max(0, Quantity − Reserved − OnlineBuffer) over the channel's warehouses − BufferUnits)`, computed in SQL; each warehouse is floored at 0 first, so one over-reserved warehouse never hides another's stock (`domains/inventory/reservations.md`).
- `ChannelListings(TenantId, ConnectionId, VariantId, ExternalSku)` unique on `(TenantId, ConnectionId, VariantId)` and on `(ConnectionId, ExternalSku)`; an imported line with an unmapped SKU makes the order `NeedsAttention`, never guessed by name.
- Imported orders: `ChannelOrders` unique `(TenantId, ConnectionId, ExternalOrderId)`; a re-delivered order is a no-op. Order lines keep the channel's price and fees as received (in minor units), not our catalog price, because the marketplace charged the buyer.
- Channel credentials are per connection, encrypted at rest, never in logs, URLs or error bodies; the tenant comes from the connection, never from the payload.
- No channel API call inside a database transaction: commit, then call (`backend/reliability/outbound-calls.md`).

### Standard — adds

- Every stock movement transaction calls `MarkChannelsDirty` for the affected variants: an upsert that bumps `ChannelSyncState.Version`. A job per connection pushes dirty rows in batches of the channel's maximum (default 200), then sets `PushedVersion` only if it is still lower than the version it read.
- One pusher per connection at a time, by a lease column (`SyncLeaseUntil`, longer than the HTTP timeout) taken with a conditional `UPDATE`; two pushers could send an older read after a newer one.
- Order import reserves stock in a savepoint inside the import transaction; `OUT_OF_STOCK` keeps the `ChannelOrders` row with `Status = 'NeedsAttention'` (an import status, not an order-state-machine status) and `Reason = 'OVERSOLD'`, pushes 0 for that variant at once, and alerts staff to cancel on the channel before its deadline.
- Channel webhooks are verified on the raw body and deduplicated in `ProcessedWebhooks (Provider, ConnectionId, EventId)` (`security/incoming-webhook-verification.md`); polling (every 5 min, overlapping window by `UpdatedAt`) backs up missed webhooks and goes through the same idempotent import.
- Channel status changes (cancelled by buyer, shipped by the marketplace's courier) go through `ChangeStatus` (`domains/commerce/order-state-machine.md`); an event for an earlier state is ignored and logged.
- A daily drift job pulls each channel's quantities and compares them with what we would push; a difference marks the row dirty and is counted on a dashboard. Sync lag (oldest dirty row age) alerts above 15 minutes.
- `429` from the channel is honoured with `Retry-After` and backoff; the dirty rows simply wait.

### Advanced — adds

- Per-channel pools: a fixed share of a hot SKU is reserved for a channel (a `Reservations` row with owner `Channel`), so a marketplace campaign cannot drain the site.
- Low-stock rule: at or below `LowStockThreshold` the channel gets 0, so the last units sell only where overselling is cheapest.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Last unit sold on the site and on Noon in the same minute | Site checkout wins the guarded reserve; the Noon import gets `OUT_OF_STOCK`, is kept as `NeedsAttention/OVERSOLD`, 0 pushed for the variant, staff alerted |
| 300 movements for one variant in a minute (POS rush) | 300 version bumps on one row, one push of the latest quantity |
| Push succeeded but the process died before `PushedVersion` was written | Row stays dirty; the next run pushes the same absolute value again, harmless |
| Stock changed while a push was in flight | Version bumped after the read; `PushedVersion` stays lower, the row is pushed again on the next run |
| Same channel order delivered by webhook and by polling | Second insert hits the unique key; no second order, no second reservation |
| Channel order line with a SKU we never mapped | Order stored, `NeedsAttention/UNMAPPED_SKU`, no stock touched until mapped |
| Webhook naming a `ConnectionId` of another tenant, or a forged signature | `401 INVALID_SIGNATURE` from the connection's own secret check, nothing stored |
| Channel API down for 6 hours | Dirty rows accumulate (one per variant, not per movement); lag alert fires at 15 min; on recovery batches drain under the rate limit |
| Admin opens or edits a `ConnectionId` of another tenant | `404 CONNECTION_NOT_FOUND`; no response ever includes the stored credentials, even for the owner (masked last 4 only) |
| Data at 100× (50,000 SKUs on 3 channels, 200 movements/s) | Partial index `(ConnectionId) WHERE "Version" > "PushedVersion"`; 200 SKUs per call; one aggregate query per batch, no per-SKU stock read |
| Twice / parallel: two job workers start the same connection's push | The lease `UPDATE` lets one in; the other returns 0 without calling the channel |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const ChannelSyncState = pgTable("ChannelSyncState", {
  TenantId: uuid("TenantId").notNull(),
  ConnectionId: uuid("ConnectionId").notNull(),
  VariantId: uuid("VariantId").notNull(),
  Version: bigint("Version", { mode: "bigint" }).notNull().default(1n),
  PushedVersion: bigint("PushedVersion", { mode: "bigint" }).notNull().default(0n),
}, (T) => [primaryKey({ columns: [T.TenantId, T.ConnectionId, T.VariantId] }), index("ChannelSyncDirty").on(T.ConnectionId).where(sql`"Version" > "PushedVersion"`)])

export async function MarkChannelsDirty(Tx: TTx, TenantId: string, VariantIds: string[]) {
  if (VariantIds.length === 0) return
  await Tx.execute(sql`
    INSERT INTO "ChannelSyncState" ("TenantId", "ConnectionId", "VariantId")
    SELECT L."TenantId", L."ConnectionId", L."VariantId" FROM "ChannelListings" L
    WHERE L."TenantId" = ${TenantId} AND ${inArray(sql`L."VariantId"`, VariantIds)}
    ON CONFLICT ("TenantId", "ConnectionId", "VariantId") DO UPDATE SET "Version" = "ChannelSyncState"."Version" + 1`)
}

type TPush = { ExternalSku: string; Quantity: number }
type TChannelClient = { SetQuantities(Items: TPush[]): Promise<void> }

export async function PushDirtyStock(TenantId: string, ConnectionId: string, Client: TChannelClient, Now: Date) {
  const LeaseUntil = new Date(Now.getTime() + 120_000)
  const [Lease] = await db.update(ChannelConnections).set({ SyncLeaseUntil: LeaseUntil })
    .where(and(eq(ChannelConnections.TenantId, TenantId), eq(ChannelConnections.Id, ConnectionId), sql`("SyncLeaseUntil" IS NULL OR "SyncLeaseUntil" < ${Now.toISOString()}::timestamptz)`))
    .returning({ BufferUnits: ChannelConnections.BufferUnits })
  if (!Lease) return 0
  try {
    const Rows = await db.execute<{ VariantId: string; ExternalSku: string; Version: string; Quantity: number }>(sql`
      SELECT S."VariantId", L."ExternalSku", S."Version"::text AS "Version",
        GREATEST(0, COALESCE(SUM(GREATEST(0, K."Quantity" - K."Reserved" - K."OnlineBuffer")), 0) - ${Lease.BufferUnits})::int AS "Quantity"
      FROM "ChannelSyncState" S
      JOIN "ChannelListings" L ON L."ConnectionId" = S."ConnectionId" AND L."VariantId" = S."VariantId" AND L."TenantId" = ${TenantId}
      LEFT JOIN "ChannelWarehouses" W ON W."ConnectionId" = S."ConnectionId" AND W."TenantId" = ${TenantId}
      LEFT JOIN "StockLevels" K ON K."TenantId" = ${TenantId} AND K."BranchId" = W."WarehouseId" AND K."ProductId" = S."VariantId"
      WHERE S."TenantId" = ${TenantId} AND S."ConnectionId" = ${ConnectionId} AND S."Version" > S."PushedVersion"
      GROUP BY S."VariantId", L."ExternalSku", S."Version"
      ORDER BY S."VariantId" LIMIT 200`)
    if (Rows.length === 0) return 0
    await Client.SetQuantities(Rows.map((R) => ({ ExternalSku: R.ExternalSku, Quantity: R.Quantity })))
    const Pushed = sql.join(Rows.map((R) => sql`(${R.VariantId}::uuid, ${R.Version}::bigint)`), sql`, `)
    await db.execute(sql`
      UPDATE "ChannelSyncState" S SET "PushedVersion" = P."Version"
      FROM (VALUES ${Pushed}) AS P("VariantId", "Version")
      WHERE S."TenantId" = ${TenantId} AND S."ConnectionId" = ${ConnectionId} AND S."VariantId" = P."VariantId" AND S."PushedVersion" < P."Version"`)
    return Rows.length
  } finally {
    await db.update(ChannelConnections).set({ SyncLeaseUntil: null }).where(and(eq(ChannelConnections.TenantId, TenantId), eq(ChannelConnections.Id, ConnectionId), eq(ChannelConnections.SyncLeaseUntil, LeaseUntil)))
  }
}
```

`ChannelConnections` carries `BufferUnits` and `SyncLeaseUntil`; `ChannelWarehouses(TenantId, ConnectionId, WarehouseId)` lists which warehouses feed a channel. `StockLevels.ProductId` holds the variant id and `BranchId` the warehouse (the names `domains/inventory/reservations.md` uses). A `Date` in a raw `sql` template goes in as `toISOString()` with `::timestamptz`; the postgres driver rejects a bare `Date` there. The lease is released only if it is still ours, so a slow run that lost its lease never frees a newer one.

Other stacks: any queue works; what matters is the version guard, absolute values and one pusher per connection.

## Verify

- [ ] `[M]` Importing the same channel order twice creates one order and one reservation.
- [ ] `[M]` Pushed quantity never goes below 0 and subtracts reserved units and the buffer.
- [ ] `[S]` 1,000 movements on one variant during a stalled push end with one more push of the final quantity.
- [ ] `[S]` An oversold import is kept as `NeedsAttention` and the channel receives 0 for that variant.
- [ ] `[A]` A per-channel pool of 10 units cannot be taken by site checkouts.

## Pitfalls

- **Pushing deltas ("−1")** → a retried push sells phantom units → absolute values.
- **Enqueuing one job per movement with its quantity** → queue floods and older values land last → dirty-version rows.
- **Rejecting an oversold marketplace order** → the buyer paid the marketplace and nobody ships → keep it, flag it, cancel on the channel.
- **Repricing imported lines from our catalog** → totals disagree with the marketplace settlement → keep the channel's amounts.

## Related

`domains/inventory/reservations.md` · `domains/inventory/multi-warehouse-allocation.md` · `domains/inventory/stock-ledger.md` · `backend/reliability/outbound-calls.md` · `security/incoming-webhook-verification.md` · `domains/fintech/reconciliation.md`
