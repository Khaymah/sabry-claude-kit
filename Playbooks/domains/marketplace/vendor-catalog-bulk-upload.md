# Vendor catalogue bulk upload

- **Situation:** marketplace vendors upload their products from Excel or CSV ("ارفع المنتجات من شيت"): thousands of new products, daily price and stock updates, a category column that does not match ours, image links in the sheet, a restricted brand, the same barcode as another vendor's product, one vendor uploading 300k rows while others wait, "the upload changed my titles without review", "my prices went live wrong".
- **Skip when:** only staff import the catalogue (`backend/files/import-export.md` and `backend/files/idempotent-imports.md` are enough); vendors sync through an API or a channel connector (`integrations/marketplace-channels-amazon-noon-jumia.md`).
- **Decision:** a vendor upload is the import job of `backend/files/idempotent-imports.md` scoped to one vendor (`VendorId` from the session forced on every row, natural key `(TenantId, VendorId, VendorSku)`, one import in progress per vendor, not per tenant); each validated row is routed by what it changes: new products and changes to title, description, images, category or brand become `ListingRevisions` for moderation, price and stock inside the guard rails apply directly in one set-based statement per chunk, and nothing in a file can make content live that the moderation queue has not seen. Limits, guard rails and codes are defaults when the project has none; the vendor scoping, moderation routing and SSRF-safe image fetching are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Template download, upload, preview with errors, apply to the vendor's own catalogue |
| Standard | Revisions for sensitive fields, direct price and stock, category mapping, image fetching by job, plan limits, per-vendor fairness, revert |
| Advanced | Shared catalogue matched by barcode (several vendors' offers on one product), scheduled price files, mirror mode |

## Rules

### Minimum — always, never cut

- `Imports` rows carry `VendorId`; unique `(TenantId, VendorId, Type, FileHash)` for live imports and one in progress per `(TenantId, VendorId, Type)` (partial unique index on `Validating`, `Applying`); a second file while one runs → `409 IMPORT_IN_PROGRESS`.
- The vendor id comes from the session; any `VendorId`, `TenantId` or listing id column in the file is ignored; a row whose `VendorSku` matches another vendor's listing is a new listing for this vendor, never an update of theirs.
- Bounds before parsing: file ≤ 20 MB, ≤ 50,000 rows, cells ≤ 10,000 chars (`backend/files/csv-edge-cases.md`); prices parsed with `ToMinor` (Arabic digits accepted) and > 0, stock an integer 0 to 1,000,000, title ≤ 200 chars → row errors in the report, all at once.
- The error report escapes formula cells (`security/csv-formula-injection.md`) and contains only this vendor's rows.
- Sensitive fields go through moderation: a new product or a changed title, description, images, category or brand creates or replaces the listing's one pending `ListingRevisions` row (`domains/marketplace/listing-moderation.md`); the live listing is unchanged until approval.

### Standard — adds

- Direct fields: price within ±50% of the live price (config) and stock apply in the chunk's transaction with one `UPDATE … FROM (VALUES …)` filtered by `TenantId` and `VendorId`, writing only rows that actually change (`IS DISTINCT FROM`); a bigger price move becomes a revision.
- Stock in the file is the vendor's on-hand quantity; available = on-hand − reserved (`domains/inventory/reservations.md`); a row below the quantity already reserved by open orders is a row error, never a negative availability.
- Category column maps through `VendorCategoryMappings(VendorId, VendorCategory, CategoryId)` saved from the first preview; required attributes per category are validated (`domains/commerce/catalog-categories-attributes.md`).
- Restricted brands need an approved brand authorisation for this vendor; otherwise `BRAND_NOT_AUTHORISED` on the row.
- Barcodes (GTIN-8/12/13/14) validated by check digit; a GTIN on another vendor's listing is not an error but flagged for the reviewer (possible copy or shared product).
- Image URLs are fetched by a background job through `SafeFetch` (`security/ssrf.md`): http(s) only, ≤ 10 MB, image types sniffed from bytes, then the image pipeline (`backend/files/image-thumbnails.md`); a failed image is a row warning and the revision waits without it.
- New listings count against the vendor's plan limit taken atomically per row batch (`domains/saas/plans-limits.md`); rows beyond it fail with `LISTING_LIMIT_REACHED` and the rest apply under the `ValidRowsOnly` policy (the default for vendor catalogues; the owner may choose `AllOrNothing`).
- Fairness: vendor imports are `WorkItems` fed by the dispatcher of `backend/reliability/tenant-fairness-noisy-neighbour.md` keyed by vendor, so one vendor's 50k rows never delay another vendor's 20-row price update by more than one chunk.
- Revert restores direct price and stock changes from `ImportChanges`; revisions created by the import are withdrawn if still pending.

### Advanced — adds

- Shared catalogue: a GTIN matching an approved product attaches the row as this vendor's offer (price, stock, condition) on that product instead of a new listing; product content is owned by the catalogue, not the vendor.
- Scheduled price files (`EffectiveFrom` column) are staged and applied by a job at the Cairo time stated, through the same routing.
- Mirror mode deactivates the vendor's listings missing from the file only when the row count is within 20% of the last import (`idempotent-imports.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| File has a `VendorId` column with another vendor's id | Ignored; every row is applied to the session's vendor |
| Row changes only the title of a live product | Revision `Pending`; live title unchanged; preview says "1 for review" |
| Price 500.00 → 240.00 in the file | Over ±50%: revision for review; live price stays 500.00 |
| Price 500.00 → 450.00 and stock 10 → 8, 5 units reserved | Applied directly in the chunk; available becomes 3 |
| Stock 2 with 5 units reserved by open orders | Row error `STOCK_BELOW_RESERVED`; nothing changed for that row |
| Image URL `http://169.254.169.254/latest/meta-data` | `SafeFetch` refuses; row warning "image could not be fetched"; no detail of the target returned |
| Vendor on a 1,000-listing plan with 990 live uploads 50 new rows | 10 created, 40 fail `LISTING_LIMIT_REACHED` (`ValidRowsOnly`) |
| Vendor B guesses an import id of vendor A | `404 IMPORT_NOT_FOUND`; reports and previews are vendor-scoped |
| Data at 100×: 2,000 vendors uploading 50k rows each on a sale eve | Streamed parse, staged rows, chunks of 1,000 per transaction with `LastRow` checkpoints; per-vendor dispatcher caps work in flight; direct updates are one statement per chunk on `(TenantId, VendorId, VendorSku)` |
| Twice / parallel: the vendor uploads the same file twice | Same `FileHash`: the existing import is returned; nothing applied twice |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function RouteRow(Row: TRow, Live: TLive | undefined, MaxJumpBps = 5_000n) {
  if (!Live) return "NewListing" as const
  const Sensitive = Row.Title !== Live.Title || Row.CategoryId !== Live.CategoryId || Row.BrandId !== Live.BrandId
    || Row.DescriptionHash !== Live.DescriptionHash || Row.ImageUrls.join("\n") !== Live.ImageUrls.join("\n")
  const Diff = Row.PriceMinor > Live.PriceMinor ? Row.PriceMinor - Live.PriceMinor : Live.PriceMinor - Row.PriceMinor
  if (Sensitive || Diff * 10_000n > Live.PriceMinor * MaxJumpBps) return "Revision" as const
  if (Row.PriceMinor !== Live.PriceMinor || Row.OnHand !== Live.OnHand) return "Direct" as const
  return "Unchanged" as const
}

export async function ApplyDirectChunk(Tx: TTx, TenantId: string, VendorId: string, ImportId: string, Rows: { ListingId: string; PriceMinor: bigint; OnHand: number }[]) {
  if (Rows.length === 0) return []
  const Values = sql.join(Rows.map((R) => sql`(${R.ListingId}::uuid, ${R.PriceMinor}::bigint, ${R.OnHand}::int)`), sql`, `)
  return Tx.execute<{ Id: string; OldPrice: string; OldOnHand: number }>(sql`
    UPDATE "Listings" AS L SET "PriceMinor" = V."Price", "OnHand" = V."OnHand", "LastImportId" = ${ImportId}
    FROM (VALUES ${Values}) AS V("Id", "Price", "OnHand"), "Listings" AS Old
    WHERE L."TenantId" = ${TenantId} AND L."VendorId" = ${VendorId} AND L."Id" = V."Id"
      AND Old."Id" = L."Id" AND V."OnHand" >= L."Reserved"
      AND (L."PriceMinor", L."OnHand") IS DISTINCT FROM (V."Price", V."OnHand")
    RETURNING L."Id", Old."PriceMinor" AS "OldPrice", Old."OnHand" AS "OldOnHand"`)
}
```

`RouteRow` runs on rows already validated and matched to the vendor's live listings by `(TenantId, VendorId, VendorSku)` in one query per chunk. `ApplyDirectChunk` joins the table to itself to return the previous values for `ImportChanges` (revert) in the same statement; the self-join reads the row as it was when the statement started. Rows not returned were unchanged or below the reserved quantity and are reported from the pre-check. `Revision` and `NewListing` rows go through `SubmitEdit` of `listing-moderation.md` with the same vendor id.

Other stacks: the same routing and one set-based update per chunk.

## Verify

- [ ] `[M]` An upload with another vendor's id or SKU never changes that vendor's listings.
- [ ] `[M]` A title change from a file is not visible publicly until a moderator approves it.
- [ ] `[S]` A 10,000-row price file applies in 10 chunk transactions and reruns resume from `LastRow`.
- [ ] `[S]` An image URL pointing at a private address is never fetched.
- [ ] `[A]` A GTIN matching an approved product creates an offer, not a second product.

## Pitfalls

- **Natural key on `Sku` alone** → vendor A's file overwrites vendor B's product with the same SKU → `(TenantId, VendorId, VendorSku)`.
- **Bulk upload writing the live row** → unreviewed titles and photos go live by the thousand → route sensitive fields to revisions.
- **One import at a time per tenant** → every vendor waits for the biggest one → per vendor, with the fairness dispatcher.

## Related

`backend/files/idempotent-imports.md` · `backend/files/import-export.md` · `domains/marketplace/listing-moderation.md` · `domains/commerce/catalog-categories-attributes.md` · `domains/inventory/reservations.md` · `security/ssrf.md` · `security/csv-formula-injection.md` · `backend/reliability/tenant-fairness-noisy-neighbour.md` · `domains/saas/plans-limits.md`
