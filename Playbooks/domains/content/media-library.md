# Media library

- **Situation:** the CMS "media" screen where editors upload images, videos, audio and PDFs once and reuse them in many articles: alt text in Arabic and English, captions and photo credits, focal point for crops, replacing a photo everywhere, "can I delete this image?", agency photos whose licence expires, the same photo uploaded 40 times, storage quota per tenant.
- **Skip when:** the upload mechanics (presigned `PUT`, type by bytes, `Files` row): `backend/files/uploads.md`; variants and thumbnails: `backend/files/image-thumbnails.md`; files attached to one business record: `backend/data/attachments-model.md`; video transcoding and streaming: `domains/content/video-streaming-hls.md`.
- **Decision:** a library item is a `MediaAssets` row over one `Ready` file, deduplicated per tenant by the file's SHA-256 with a partial unique index, carrying its own metadata (alt per language, caption, credit, licence, focal point); content references assets by `AssetId`, never by URL, and every published revision records its references in `MediaUsages`, so deleting an asset in use is refused and replacing one swaps the file under the same id; public assets are served from immutable CDN keys, premium or private ones only through signed URLs; storage is counted by a conditional update on the tenant's quota row. Limits, quotas and codes are defaults when the project has none; the owner's rules win. Tenant filter, type checks by content, usage protection and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few editors: library list, alt text, references by id, no deletion of used assets |
| Standard | Busy newsroom or many tenants: dedupe, usages, replace, licences, focal point, quotas, search |
| Advanced | Hundreds of thousands of assets: rights management, AI alt suggestions reviewed by editors, cold storage |

## Rules

### Minimum — always, never cut

- `MediaAssets(Id, TenantId, FileId, ContentHash, Kind, Title, AltAr, AltEn, IsDecorative, Caption, Credit, Width, Height, Status, Version, DeletedAt, CreatedBy, CreatedAt)`; `Kind` from the detected type (`image`, `video`, `audio`, `pdf`), never from the extension.
- Allowed types are an allow-list (JPEG, PNG, WebP, AVIF, GIF, MP4, M4A/MP3, PDF); SVG and HTML are refused or rasterised (`security/file-upload-attacks.md`); images are re-encoded with metadata and GPS stripped.
- Article bodies store `{ AssetId, Variant }` nodes; the renderer builds URLs at render time from the asset, so a replaced file or a changed CDN host never leaves broken links in stored HTML.
- Every list, search and pick dialog filters by tenant and `DeletedAt IS NULL`; another tenant's asset id in an article body is dropped by the sanitiser, and the asset API answers `404 MEDIA_NOT_FOUND`.
- Title at most 200 characters, alt at most 250 per language, caption and credit at most 500 → else `400 VALIDATION_FAILED`; all plain text, escaped when rendered.

### Standard — adds

- Dedupe: `Files.Sha256` computed when the upload completes; partial unique index `(TenantId, ContentHash) WHERE "DeletedAt" IS NULL` on `MediaAssets`; uploading the same bytes again returns the existing asset (`200`, `Deduplicated: true`) and the new file object is deleted by a job.
- Usages: publishing a revision syncs `MediaUsages(TenantId, AssetId, EntityType, EntityId)` (unique on all four) from the asset ids found in the revision, inside the publish transaction; drafts do not count.
- Delete: lock the asset, then check usages in a second statement; any usage → `409 MEDIA_IN_USE` with up to 20 usages in `Details`; publishing locks the referenced assets `FOR SHARE` and refuses deleted ones with `409 MEDIA_DELETED`, so a delete and a publish cannot pass each other.
- Replace: a new file under the same `AssetId` (same `Kind` required → else `400`), the size difference charged by the same conditional quota update, new storage keys for every variant, the old file kept for 30 days for rollback; pages pick it up when their HTML is purged.
- Public assets live under `media/<TenantId>/<AssetId>/<VariantHash>.<ext>` with `public, max-age=31536000, immutable` (`quality/performance/cdn-static-assets.md`); assets used by premium articles are `Visibility = Private` and served by signed URLs after the article's access check (`domains/content/paywall-content.md`).
- Alt text: publishing an article with an image that has no alt in the article's language and is not marked decorative → `409 PUBLISH_BLOCKED` with the asset ids in `Details` (`frontend/accessibility.md`).
- Focal point `(FocalX, FocalY)` in 0..1 drives crops for every variant; changing it bumps the variant version and regenerates (`backend/files/image-thumbnails.md`).
- Licences: `License`, `LicenseExpiresAt`; a daily job lists published articles using assets that expire within 7 days and, on expiry, swaps them for a placeholder in rendering until an editor replaces them.
- Storage quota: `TenantStorage.UsedBytes + Size <= LimitBytes` as one conditional update in the asset's transaction → else `409 STORAGE_QUOTA_EXCEEDED` (`domains/saas/plans-limits.md`); purge of deleted assets decrements it.
- Search by title, alt and credit through the folded `NameKeyV2` columns with a trigram index (`backend/data/search.md`); library pages are keyset-paged by `(CreatedAt DESC, Id DESC)`.

### Advanced — adds

- AI-suggested alt text and tags stored as drafts that an editor approves (`ai/vision-inputs.md`); never published unreviewed.
- Assets unused for 12 months move to a cold storage class; a request for one restores it by a job.

## Edge cases

| Case | Expected behaviour |
|---|---|
| The same press photo uploaded by 3 editors | One asset; the second and third uploads return it with `Deduplicated: true`; quota counted once |
| Two editors upload identical bytes at the same moment | The partial unique index lets one insert win; the other returns the winner's asset and does not touch the quota |
| Editor deletes a photo used in 12 published articles | `409 MEDIA_IN_USE` with the 12 usages listed |
| Delete and publish of an article using that asset run together | The publish's `FOR SHARE` and the delete's `FOR UPDATE` serialise: either the publish fails with `409 MEDIA_DELETED` or the delete fails with `409 MEDIA_IN_USE` |
| Photo replaced with a corrected crop | Same `AssetId`, new keys; articles show the new image after their HTML purge; no stale image under the old URL for a year |
| Upload of an `.svg` with a script, or a `.jpg` that is really HTML | Refused by content detection (`400 MEDIA_TYPE_NOT_ALLOWED`) |
| Agency licence ends tonight | The article renders a placeholder from midnight in the tenant zone; editors were warned 7 days before |
| Arabic article with an image that has only `AltEn` | `409 PUBLISH_BLOCKED` listing the asset, unless it is marked decorative |
| Attacker puts another tenant's `AssetId` in an article body | Sanitiser drops the node; nothing renders; the asset API returns `404` |
| Upload that would pass the tenant's 50 GB quota | `409 STORAGE_QUOTA_EXCEEDED`; no asset row; the stray file is removed by the cleanup job |
| Data at 100×: 800k assets, editors search "مؤتمر" | Trigram on the folded title and alt, keyset page of 50, thumbnails signed or CDN URLs for the page only |
| Twice / parallel: two editors replace the same asset | `Version` on the asset: the second gets `409 EDIT_CONFLICT` with the current file |

## Example — Standard, Bun + Hono + Drizzle

```ts
const AssetInput = z.object({ FileId: z.uuid(), Title: z.string().trim().min(1).max(200), AltAr: z.string().max(250).optional(), AltEn: z.string().max(250).optional(), IsDecorative: z.boolean().default(false) })

export async function CreateAsset(Ctx: TCtx, Input: unknown) {
  const I = AssetInput.parse(Input)
  return Db.transaction(async (Tx) => {
    const [File] = await Tx.select({ Size: Files.SizeBytes, Hash: Files.Sha256, Mime: Files.MimeType }).from(Files)
      .where(and(eq(Files.TenantId, Ctx.TenantId), eq(Files.Id, I.FileId), eq(Files.OwnerId, Ctx.UserId), eq(Files.Status, "Ready")))
    if (!File) throw new AppError("FILE_NOT_FOUND", 404)
    const Kind = KindFromMime(File.Mime)
    if (!Kind) throw new AppError("MEDIA_TYPE_NOT_ALLOWED", 400)
    const [Asset] = await Tx.insert(MediaAssets).values({ TenantId: Ctx.TenantId, FileId: I.FileId, ContentHash: File.Hash, Kind, Title: I.Title, AltAr: I.AltAr, AltEn: I.AltEn, IsDecorative: I.IsDecorative, Status: "Processing", CreatedBy: Ctx.UserId })
      .onConflictDoNothing({ target: [MediaAssets.TenantId, MediaAssets.ContentHash], where: sql`"DeletedAt" IS NULL` })
      .returning({ Id: MediaAssets.Id })
    if (!Asset) {
      const [Existing] = await Tx.select({ Id: MediaAssets.Id }).from(MediaAssets)
        .where(and(eq(MediaAssets.TenantId, Ctx.TenantId), eq(MediaAssets.ContentHash, File.Hash), isNull(MediaAssets.DeletedAt)))
      await EnqueueMany(Tx, Ctx.TenantId, [{ Name: "Files.DeleteOrphan", Data: { FileId: I.FileId } }])
      return { AssetId: Existing.Id, Deduplicated: true }
    }
    const [Quota] = await Tx.update(TenantStorage).set({ UsedBytes: sql`${TenantStorage.UsedBytes} + ${File.Size}` })
      .where(and(eq(TenantStorage.TenantId, Ctx.TenantId), sql`${TenantStorage.UsedBytes} + ${File.Size} <= ${TenantStorage.LimitBytes}`))
      .returning({ UsedBytes: TenantStorage.UsedBytes })
    if (!Quota) throw new AppError("STORAGE_QUOTA_EXCEEDED", 409)
    await EnqueueMany(Tx, Ctx.TenantId, [{ Name: "Media.BuildVariants", Data: { AssetId: Asset.Id }, DedupeKey: `Media:${Asset.Id}:Variants:1` }])
    return { AssetId: Asset.Id, Deduplicated: false }
  })
}

export async function DeleteAsset(Ctx: TCtx, AssetId: string) {
  return Db.transaction(async (Tx) => {
    const [Asset] = await Tx.select({ Id: MediaAssets.Id }).from(MediaAssets)
      .where(and(eq(MediaAssets.TenantId, Ctx.TenantId), eq(MediaAssets.Id, AssetId), isNull(MediaAssets.DeletedAt))).for("update")
    if (!Asset) throw new AppError("MEDIA_NOT_FOUND", 404)
    const Used = await Tx.select({ EntityType: MediaUsages.EntityType, EntityId: MediaUsages.EntityId }).from(MediaUsages)
      .where(and(eq(MediaUsages.TenantId, Ctx.TenantId), eq(MediaUsages.AssetId, AssetId))).limit(20)
    if (Used.length) throw new AppError("MEDIA_IN_USE", 409, Used)
    await Tx.update(MediaAssets).set({ DeletedAt: new Date() }).where(and(eq(MediaAssets.TenantId, Ctx.TenantId), eq(MediaAssets.Id, AssetId)))
  })
}
```

The insert comes before the quota update, so a duplicate upload never charges the quota, and a quota failure rolls the asset row back. The partial-index target repeats the index predicate (`DeletedAt IS NULL`), so a deleted asset with the same hash does not block a fresh upload. The publish path locks referenced assets with `.for("share")` over `inArray(MediaAssets.Id, Ids)` before syncing `MediaUsages`; with the delete's lock-then-check order that makes the two exclusive.

Other stacks: Cloudinary or ImageKit as the library store keep their own asset ids; still keep `MediaUsages` and the delete guard on our side.

## Verify

- [ ] `[M]` Uploading a renamed HTML file as `.jpg` is refused; a re-encoded JPEG has no GPS EXIF.
- [ ] `[M]` Rendering an article after its image's CDN host changed shows working images (URLs built at render).
- [ ] `[S]` 10 parallel uploads of identical bytes give one asset and one quota charge.
- [ ] `[S]` Deleting a used asset returns `409 MEDIA_IN_USE`; after unpublishing every article that used it, deletion succeeds.
- [ ] `[S]` Publishing an Arabic article with an image lacking `AltAr` returns `409 PUBLISH_BLOCKED`.
- [ ] `[A]` An AI alt suggestion is not visible on the public page until an editor approves it.

## Pitfalls

- **Article HTML storing full image URLs** → host changes and replacements break old articles → asset id nodes, URLs at render.
- **Deleting an asset because "nothing in the library list uses it"** → broken images on published pages → `MediaUsages` from published revisions.
- **Overwriting the object on replace** → CDN and browsers serve the old image for a year → new keys.
- **Quota as `SUM(size)` checked before the insert** → parallel uploads pass the limit → conditional update.

## Related

`backend/files/uploads.md` · `backend/files/image-thumbnails.md` · `security/file-upload-attacks.md` · `quality/performance/image-optimization.md` · `quality/performance/cdn-static-assets.md` · `domains/content/cms-publishing.md` · `domains/content/video-streaming-hls.md` · `frontend/image-cropper-gallery.md`
