# Wishlists and back-in-stock alerts

- **Situation:** favourites or wishlist ("المفضلة"), sharing a wishlist, "notify me when available" ("بلغني لما يتوفر"), price-drop alerts on saved items, "10,000 people were notified for 5 units", "I got the same alert three times".
- **Skip when:** marketing campaigns to a segment (`domains/crm/email-campaigns.md`); the platform (Shopify app, Klaviyo) already owns alerts and only receives stock events.
- **Decision:** a wishlist item is a unique `(TenantId, UserId, VariantId)` row; a back-in-stock request is a one-shot subscription unique per `(TenantId, ContactId, VariantId)` while `Waiting`, fired by a stock-crossing event written as an outbox row in the same transaction as the movement that made the variant sellable; a job notifies waiting subscribers in oldest-first waves sized to the available quantity and marks each `Notified` with a guarded update, so nobody is alerted twice for one restock. Alerts never reserve stock.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Logged-in wishlist, back-in-stock alert by email for logged-in users |
| Standard | Guest alerts by email or phone with consent, waves, quiet hours, shared wishlists |
| Advanced | Price-drop alerts, very popular drops (tens of thousands waiting), several channels and branches |

## Rules

### Minimum — always, never cut

- Wishlist and subscription rows reference `VariantId` (`domains/commerce/product-variants-skus.md`); the variant is checked through the tenant filter, unknown or foreign → `404`.
- Adding twice is idempotent: `INSERT … ON CONFLICT DO NOTHING`, returning `200` with the existing row.
- Every wishlist read, update and delete filters by `UserId` from the session and `TenantId`; a wishlist id of another user → `404` (`backend/auth/rbac.md`).
- The "notify me" endpoint answers `202` whether the contact already subscribed or not, so it cannot be used to check who is subscribed.
- Sending happens in a background job, never inside the stock transaction (`backend/reliability/background-jobs.md`).

### Standard — adds

- The trigger is a crossing: available (`Quantity - Reserved`) goes from below `MinNotifyQuantity` (default 1) to at or above it; the movement transaction calls `Enqueue(Tx, TenantId, "Stock.BackInStock", { VariantId, BranchId, Available })`, an `Outbox` row committed with the movement (`backend/reliability/background-jobs.md`).
- The job claims a wave: `UPDATE "StockAlerts" SET "Status" = 'Notified', "NotifiedAt" = $Now WHERE "Id" IN (SELECT … WHERE "TenantId" = $t AND "VariantId" = $v AND "Status" = 'Waiting' ORDER BY "CreatedAt" LIMIT $n FOR UPDATE SKIP LOCKED) RETURNING`; then sends. Wave size `n` = available × `WaveFactor` (default 3), next wave only if stock remains after `WaveGap` (default 30 min).
- Guest subscriptions need explicit consent and a double opt-in link for email; each message carries an unsubscribe link (`backend/workflows/notification-preferences.md`).
- Quiet hours in `Africa/Cairo` (default 22:00–09:00) defer sends, not drop them (`domains/messaging/notifications.md`).
- Input bounds: email ≤ 254 chars and valid, phone normalised to E.164 (`domains/egypt/phone-numbers.md`), max 50 active alerts per contact and 500 wishlist items per user → `409 LIMIT_REACHED`.
- A variant deleted or discontinued closes its waiting alerts as `Cancelled` with no message.

### Advanced — adds

- Price-drop alerts fire when the effective price falls by at least the tenant's threshold (default 10%) below the price saved on the wishlist row, at most once per item per 7 days.
- Shared wishlists use a random 128-bit token in the URL, revocable; the shared view shows products only, never the owner's name or email unless they opt in.
- Per-branch alerts for click-and-collect follow the branch the contact chose.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Stock goes 0 → 5 → 0 → 3 within ten minutes | Two crossing events; the first wave's subscribers are already `Notified`; the second wave takes the next oldest `Waiting` ones; nobody gets two alerts |
| 10,000 waiting, 5 units arrive | First wave notifies 15, oldest first; more waves only while stock remains |
| One returned unit makes available 1 | Fires only if `MinNotifyQuantity` is 1; tenants with high-demand items set it higher |
| Same email subscribes twice, or user double-clicks "notify me" | Unique `(TenantId, ContactId, VariantId) WHERE Status = 'Waiting'`; one row, response `202` |
| A notified contact asks again | A new `Waiting` row is allowed (the partial index ignores `Notified` rows) |
| Restock at 02:00 Cairo | Wave claimed at 09:00 local, when quiet hours end; DST handled by the zone, not a fixed offset |
| Attacker posts `VariantId` of another tenant or a wishlist id of another user | `404`, nothing created, existence not revealed |
| Script subscribes 10,000 variants for one email | Capped at 50 active per contact → `409 LIMIT_REACHED`; endpoint rate-limited per IP |
| Unsubscribed contact on a waiting alert | Skipped at send time and marked `Cancelled` |
| Data at 100× (2M waiting alerts, 50 restocks a minute) | Wave query on index `(TenantId, VariantId, Status, CreatedAt)`; batches of 500 sent through a queue; never one job per subscriber in the transaction |
| Twice / parallel: two job workers handle the same crossing event | The claim transaction inserts `ProcessedEvents (EventId, Handler)` first; the second delivery hits the key and claims nothing, so the wave is not doubled. `FOR UPDATE SKIP LOCKED` plus the `Status = 'Waiting'` guard keep each alert in one claim |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ClaimWave(EventId: string, TenantId: string, VariantId: string, Size: number, Now: Date) {
  if (!Number.isSafeInteger(Size) || Size < 1 || Size > 5_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Size", Code: "out_of_range", Params: { Min: 1, Max: 5_000 } }])
  return db.transaction(async (Tx) => {
    const First = await Tx.insert(ProcessedEvents).values({ EventId, Handler: "StockAlert.ClaimWave" }).onConflictDoNothing().returning({ EventId: ProcessedEvents.EventId })
    if (First.length === 0) return 0
    const Claimed = await Tx.execute<{ Id: string; ContactId: string; Channel: string }>(sql`
      UPDATE "StockAlerts" SET "Status" = 'Notified', "NotifiedAt" = ${Now.toISOString()}::timestamptz
      WHERE "TenantId" = ${TenantId} AND "Id" IN (
        SELECT "Id" FROM "StockAlerts"
        WHERE "TenantId" = ${TenantId} AND "VariantId" = ${VariantId} AND "Status" = 'Waiting'
        ORDER BY "CreatedAt", "Id" LIMIT ${Size} FOR UPDATE SKIP LOCKED)
      AND "Status" = 'Waiting'
      RETURNING "Id", "ContactId", "Channel"`)
    await EnqueueMany(Tx, TenantId, Claimed.map((A) => ({
      Name: "StockAlert.Send", Data: { AlertId: A.Id, ContactId: A.ContactId, Channel: A.Channel, VariantId }, SingletonKey: `stock-alert:${A.Id}`,
    })))
    return Claimed.length
  })
}

export async function Subscribe(TenantId: string, ContactId: string, VariantId: string) {
  if (!IsUuid(VariantId)) throw new AppError("VARIANT_NOT_FOUND", 404)
  return db.transaction(async (Tx) => {
    const [Variant] = await Tx.select({ Id: ProductVariants.Id }).from(ProductVariants)
      .where(and(eq(ProductVariants.TenantId, TenantId), eq(ProductVariants.Id, VariantId), eq(ProductVariants.IsDeleted, false)))
    if (!Variant) throw new AppError("VARIANT_NOT_FOUND", 404)
    await Tx.select({ Id: Contacts.Id }).from(Contacts).where(and(eq(Contacts.TenantId, TenantId), eq(Contacts.Id, ContactId))).for("update")
    const [{ Active }] = await Tx.select({ Active: count() }).from(StockAlerts)
      .where(and(eq(StockAlerts.TenantId, TenantId), eq(StockAlerts.ContactId, ContactId), eq(StockAlerts.Status, "Waiting")))
    if (Active >= 50) throw new AppError("LIMIT_REACHED", 409)
    await Tx.insert(StockAlerts).values({ TenantId, ContactId, VariantId, Status: "Waiting" }).onConflictDoNothing()
  })
}
```

A follow-up wave after `WaveGap` is its own job with its own `EventId`. `EnqueueMany` (`backend/reliability/background-jobs.md`) writes one multi-row `Outbox` insert in the claim's transaction, so a rollback queues nothing; a claimed alert is never `Waiting` again, so a re-run cannot claim it twice. The outbox delivers at least once: the send handler sets `SentAt` with a guarded `UPDATE … WHERE "SentAt" IS NULL` and passes the alert id as the provider's idempotency key, so a redelivered job sends nothing new. The per-contact cap is counted on `(TenantId, ContactId, Status)` with the contact row locked first, so parallel requests cannot pass 50 together.

Other stacks: with pg-boss as the sender queue, `singletonKey` dedupes only on a queue created with policy `singleton`, `stately`, `short` or `exclusive`; the alert's `Status` and `SentAt` guards stay the real protection.

## Verify

- [ ] `[M]` Adding the same variant to the wishlist twice leaves one row.
- [ ] `[M]` A wishlist id of another user returns 404 on read and delete.
- [ ] `[S]` Restock 5 with 100 waiting: 15 notified, 85 still `Waiting`; a second run of the same event notifies nobody new.
- [ ] `[S]` Restock at 02:00 Cairo sends at 09:00 Cairo.
- [ ] `[A]` A 10% price drop alerts once; a second drop within 7 days does not.

## Pitfalls

- **Notifying everyone on every restock** → 10,000 disappointed customers for 5 units → waves sized to stock.
- **Alert sent inside the stock transaction** → slow receiving and lost alerts on rollback → outbox plus job.
- **Trigger on every positive movement** → alert storm from tiny returns → crossing rule with a threshold.
- **Different responses for subscribed and new contacts** → contact enumeration → always 202.

## Related

`domains/inventory/stock-ledger.md` · `domains/messaging/notifications.md` · `backend/workflows/notification-preferences.md` · `backend/reliability/background-jobs.md` · `domains/commerce/abandoned-cart-recovery.md`
