# Digital products and downloads

- **Situation:** selling e-books, courses' files, software, templates or game codes ("منتج رقمي", "كود تفعيل", "لينك تحميل"), download after payment, download limits, license keys from a pool, "the key was sent to two customers", "the download link was shared on Facebook", refund of a digital item.
- **Skip when:** access to an online course or subscription inside the app (that is an entitlement checked per request: `domains/saas/plans-limits.md`); the generic mechanics of private files and signed links are `backend/files/signed-urls-storage.md`, which this file builds on.
- **Decision:** paying creates an `Entitlements` row per order line, once, keyed by the line; downloads go through an authenticated endpoint that checks the entitlement and a guarded download counter, then redirects to a signed storage URL valid for minutes; license keys are pre-loaded pool rows claimed with `FOR UPDATE SKIP LOCKED` in the same transaction that creates the entitlement, so a key is never given twice. A refund or chargeback revokes the entitlement and its key.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few files, download from the customer's account after payment |
| Standard | Download limits, guest buyers by email link, license key pools, refunds |
| Advanced | Versioned files and updates, per-device activation, keys fetched from a vendor API, watermarking |

## Rules

### Minimum — always, never cut

- The entitlement is created only when the payment is confirmed (`domains/payments-egypt/gateway-checkout.md`), never at order creation; unique `(TenantId, OrderLineId)`.
- Files live in private storage under a tenant path; the app never returns a permanent public URL (`backend/files/signed-urls-storage.md`).
- The download endpoint loads the entitlement with `UserId` (or the guest token's entitlement id) and `TenantId` in the query; any other id → `404`.
- Signed URLs live at most 5 minutes, are created per request and never logged; the redirect sets `Cache-Control: no-store`.
- License keys are stored encrypted at rest, shown only to the entitled buyer, never written to logs or analytics.

### Standard — adds

- Download limit: `UPDATE "Entitlements" SET "DownloadCount" = "DownloadCount" + 1 WHERE "TenantId" = $t AND "Id" = $id AND "Status" = 'Active' AND "DownloadCount" < "MaxDownloads" RETURNING`; no row → re-read: revoked → `410 ENTITLEMENT_REVOKED`, else `409 DOWNLOAD_LIMIT_REACHED` (defaults; keep the project's codes).
- Guest buyers get an emailed link with a random 128-bit token stored as a hash, expiring after the owner's window (default 30 days); re-send goes only to the order's email.
- Key pools: `LicenseKeys(Id, TenantId, VariantId, KeyCiphertext, Status, EntitlementId)`; claim with `SELECT … WHERE "Status" = 'Available' … LIMIT n FOR UPDATE SKIP LOCKED`, then set `Assigned` and the entitlement id in the same transaction.
- Pool empty at payment → entitlement `PendingKey`, the buyer sees "your key is coming", staff is alerted; a job assigns keys when the pool is refilled, oldest first.
- Pool low-stock alert at a threshold per variant (default 20).
- Refund or chargeback → entitlement `Revoked` and its key `Revoked` (not returned to the pool) in the refund's transaction; existing signed URLs simply expire.
- Digital lines skip shipping and stock reservation; a mixed cart fulfils digital lines at payment and physical lines through shipping.

### Advanced — adds

- File versions: the entitlement grants the product, and downloads serve the current version unless the product is sold per version.
- Activations per key (`KeyActivations(KeyId, DeviceHash)` unique, cap per key) checked by the activation API with rate limits.
- PDF watermarking with the buyer's order number done in a job, cached per entitlement.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Payment webhook delivered twice | Unique `(TenantId, OrderLineId)` on entitlements: second insert does nothing, no second key claimed |
| Two orders paid at the same second for the last key in the pool | `SKIP LOCKED`: one claims the key; the other's entitlement is `PendingKey`, alerted, never the same key |
| Sixth download with `MaxDownloads = 5` | `409 DOWNLOAD_LIMIT_REACHED`; support can raise the limit with an audit entry |
| Download after refund | `410 ENTITLEMENT_REVOKED`; no new signed URL |
| Download while the key is still `PendingKey` | `409 ENTITLEMENT_PENDING`; the counter does not move |
| Signed URL posted publicly | Expires within 5 minutes; each new URL needs the buyer's session or token and counts a download |
| Entitlement id of another user or tenant in the URL | `404`, same body as unknown |
| Guest token guessed or brute-forced | Hash lookup on a 128-bit token; endpoint rate-limited per IP → `429` |
| File of 2 GB, 10,000 downloads an hour | The app only issues the redirect; bytes flow from storage or CDN; the counter update is one indexed row |
| Data at 100× (5M entitlements, 1M keys) | Lookups by primary key with tenant; pool claim on partial index `(TenantId, VariantId) WHERE "Status" = 'Available'` |
| Twice / parallel: buyer double-clicks download | Two guarded increments; with 1 left exactly one succeeds, the other gets `409 DOWNLOAD_LIMIT_REACHED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function GrantEntitlement(Tx: Tx, TenantId: string, Line: { Id: string; VariantId: string; UserId: string | null }, NeedsKey: boolean) {
  const [Ent] = await Tx.insert(Entitlements)
    .values({ TenantId, OrderLineId: Line.Id, VariantId: Line.VariantId, UserId: Line.UserId, Status: NeedsKey ? "PendingKey" : "Active" })
    .onConflictDoNothing()
    .returning({ Id: Entitlements.Id })
  if (!Ent || !NeedsKey) return
  const [Key] = await Tx.select({ Id: LicenseKeys.Id }).from(LicenseKeys)
    .where(and(eq(LicenseKeys.TenantId, TenantId), eq(LicenseKeys.VariantId, Line.VariantId), eq(LicenseKeys.Status, "Available")))
    .orderBy(LicenseKeys.Id).limit(1).for("update", { skipLocked: true })
  if (!Key) return Enqueue(Tx, TenantId, "Alerts.KeyPoolEmpty", { VariantId: Line.VariantId, EntitlementId: Ent.Id }, `key-pool-empty:${Line.VariantId}`)
  await Tx.update(LicenseKeys).set({ Status: "Assigned", EntitlementId: Ent.Id })
    .where(and(eq(LicenseKeys.TenantId, TenantId), eq(LicenseKeys.Id, Key.Id), eq(LicenseKeys.Status, "Available")))
  await Tx.update(Entitlements).set({ Status: "Active" }).where(and(eq(Entitlements.TenantId, TenantId), eq(Entitlements.Id, Ent.Id)))
}

app.get("/downloads/:Id", RequireAuth, async (C) => {
  const { TenantId, UserId } = C.get("Ctx")
  const Id = C.req.param("Id")
  if (!IsUuid(Id)) throw new AppError("ENTITLEMENT_NOT_FOUND", 404)
  const [Row] = await db.update(Entitlements).set({ DownloadCount: sql`${Entitlements.DownloadCount} + 1` })
    .where(and(eq(Entitlements.TenantId, TenantId), eq(Entitlements.Id, Id), eq(Entitlements.UserId, UserId),
      eq(Entitlements.Status, "Active"), lt(Entitlements.DownloadCount, Entitlements.MaxDownloads)))
    .returning({ VariantId: Entitlements.VariantId })
  if (!Row) {
    const [Current] = await db.select({ Status: Entitlements.Status }).from(Entitlements)
      .where(and(eq(Entitlements.TenantId, TenantId), eq(Entitlements.Id, Id), eq(Entitlements.UserId, UserId)))
    if (!Current) throw new AppError("ENTITLEMENT_NOT_FOUND", 404)
    if (Current.Status === "Revoked") throw new AppError("ENTITLEMENT_REVOKED", 410)
    if (Current.Status === "PendingKey") throw new AppError("ENTITLEMENT_PENDING", 409)
    throw new AppError("DOWNLOAD_LIMIT_REACHED", 409)
  }
  const Url = await SignedDownloadUrl(TenantId, Row.VariantId, 300)
  C.header("Cache-Control", "no-store")
  return C.redirect(Url, 302)
})
```

`GrantEntitlement` runs inside the payment-confirmation transaction; `Enqueue` is the outbox helper of `backend/reliability/background-jobs.md`, so the staff alert commits with the entitlement and no network call happens inside the transaction. A `PendingKey` entitlement fails the `Active` guard and gets its own `409 ENTITLEMENT_PENDING`, so the buyer sees "your key is coming", not "limit reached".

Other stacks: S3 `getSignedUrl` or R2 presigned URLs with a 300-second expiry; never a bucket made public "for downloads".

## Verify

- [ ] `[M]` An unpaid order has no entitlement and the download returns 404.
- [ ] `[M]` 50 parallel payments for 10 keys: 10 distinct keys assigned, 40 `PendingKey`, no key twice.
- [ ] `[S]` The download after a refund returns 410 and no URL.
- [ ] `[S]` The signed URL stops working after 5 minutes.
- [ ] `[A]` A key's activation over its device cap is refused.

## Pitfalls

- **Public bucket URL in the confirmation email** → shared forever → authenticated endpoint plus short signed URL.
- **Key picked with `ORDER BY random() LIMIT 1` without a lock** → same key to two buyers → `FOR UPDATE SKIP LOCKED`.
- **Entitlement at order creation** → unpaid downloads → at payment confirmation.
- **Revoked keys back in the pool** → a refunded buyer's key is resold while still activated → `Revoked`, never reused.

## Related

`backend/files/signed-urls-storage.md` · `domains/payments-egypt/gateway-checkout.md` · `backend/reliability/idempotency.md` · `backend/reliability/rate-limit.md` · `domains/commerce/returns.md`
