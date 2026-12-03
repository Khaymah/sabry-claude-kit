# Serving private files with signed URLs

- **Situation:** showing or downloading private files (invoices, ID scans, contracts, medical reports), links in emails, images in a list of 50 rows, "the download link works for anyone who has it", "the link expired", files of one tenant reachable by another.
- **Skip when:** the upload flow itself (presigned `PUT`, type checks, `Files` row): `backend/files/uploads.md`. Public assets (product images on a CDN) need no signing.
- **Decision:** every object lives in a private bucket under `tenants/<TenantId>/<Purpose>/<FileId>`; the app checks permission on the `Files` row, then returns a presigned `GET` that lives minutes and fixes `Content-Disposition` and `Content-Type`; signed URLs are never stored, cached past their life, or put in emails, which link to an app route that re-checks and redirects. Lifetimes and paths are defaults when the project has none, and the owner's or project's existing ones win; the permission check before signing and the tenant prefix are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One bucket, a few private document types |
| Standard | Tenants, emails with file links, lists with thumbnails, audit of downloads |
| Advanced | Sensitive documents: per-download audit, watermarking, CDN signed cookies, per-tenant keys |

## Rules

### Minimum — always, never cut

- Buckets are private; no public-read ACL or policy on any prefix holding user files. Public assets use a separate bucket.
- Object keys are built by the server from ids: `tenants/<TenantId>/<Purpose>/<FileId>`; never from a client path or filename.
- Signing happens only after loading the `Files` row with the tenant filter and checking access to its parent record (`backend/auth/rbac.md`); a file the user cannot see → `404`, same as missing.
- Presigned `GET` lifetime: 5 minutes for documents (default), at most 1 hour for images rendered in pages; never days.
- The signature fixes `ResponseContentDisposition` (`attachment` for documents, with an RFC 5987 encoded Arabic filename) and `ResponseContentType` from the stored, detected type, so a stored HTML or SVG never renders inline on our origin.
- Signed URLs are not stored in the database, logs or analytics; store `FileId` and sign on read.

### Standard — adds

- Emails, SMS and WhatsApp messages link to `GET /files/:Id/download` in the app, which re-checks the session (or a single-use, short token for signed-out recipients) and answers `302` to a fresh presigned URL.
- Lists sign in one pass for the visible page only (50 rows → 50 local HMAC computations, no network); the client re-requests the list when URLs near expiry instead of caching them.
- `Cache-Control: private, max-age` on the redirect response no longer than the URL's life; responses holding signed URLs are not cached by a shared cache or CDN.
- Pages that show private files send `Referrer-Policy: no-referrer` or `strict-origin` so signed URLs do not leak to third-party scripts (`security/headers-cors-csrf.md`).
- Downloads of sensitive purposes (ID scans, contracts) write an audit entry: who, which file, when (`backend/data/audit-log.md`).
- Deleting a file or its record removes the object by a job; access ends at once because signing depends on the row, and within minutes for URLs already issued.
- Bucket CORS allows only the app's origins and only the methods used.

### Advanced — adds

- CDN in front of the private bucket with signed cookies for a session's prefix, when pages show hundreds of private images.
- Watermark with the viewer's name for sensitive documents, generated per download in a job.
- Encryption with per-tenant keys where a client contract requires it.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User B requests `/files/<A's FileId>/download` | `404`; no URL is signed |
| Key in the request body like `tenants/<other>/invoices/x.pdf` | Ignored: the API accepts only `FileId`, keys are built server-side |
| Signed URL forwarded to someone outside the company | Works only until it expires (5 min); the forwarded email link still requires the app's check |
| User's access revoked while a URL is open | New signatures refused at once; the issued URL dies at expiry; truly sensitive files are proxied through the app instead |
| Arabic filename `عقد الايجار.pdf` | Downloaded with the Arabic name via `filename*=UTF-8''…`; the key stays the id |
| Stored file is an SVG with script uploaded before type checks existed | Served as `attachment` with `nosniff`; never inline from our origin; re-scan old rows (`backend/files/uploads.md`) |
| Email opened 3 days later | The app link re-checks and signs a fresh URL; no "expired" link in the email |
| Server clock 10 minutes off | URLs already expired or valid too long; NTP on servers is part of deploy (`devops/vps-setup.md`) |
| Data at 100×: list of 50 invoices with thumbnails per page, millions of files | Signing is local and per visible row; listing never calls the bucket; keys are prefixed by tenant |
| Twice / parallel: the same download clicked twice | Two fresh URLs, both valid; audit records two downloads; no state changes |

## Example — Standard, Bun + Hono + S3-compatible storage

```ts
import { GetObjectCommand } from "@aws-sdk/client-s3"
import { getSignedUrl } from "@aws-sdk/s3-request-presigner"

export const FileKey = (TenantId: string, Purpose: string, FileId: string) => `tenants/${TenantId}/${Purpose}/${FileId}`

export async function SignDownload(Ctx: TCtx, FileId: string, Seconds = 300) {
  const [File] = await Db.select().from(Files)
    .where(and(eq(Files.Id, FileId), eq(Files.TenantId, Ctx.TenantId), eq(Files.Status, "Ready"), NotDeleted(Files)))
  if (!File || !(await CanReadParent(Ctx, File))) throw new AppError("FILE_NOT_FOUND", 404)
  const Name = encodeURIComponent(File.OriginalName).replace(/['()*]/g, (Ch) => `%${Ch.charCodeAt(0).toString(16).toUpperCase()}`)
  return getSignedUrl(Storage(), new GetObjectCommand({
    Bucket: GetSetting("Storage.PrivateBucket"),
    Key: File.StorageKey,
    ResponseContentDisposition: `attachment; filename="file"; filename*=UTF-8''${Name}`,
    ResponseContentType: File.MimeType,
  }), { expiresIn: Seconds })
}

FilesRoutes.get("/:Id/download", async (c) => {
  const Url = await SignDownload(c.get("Ctx"), FileIdSchema.parse(c.req.param("Id")))
  c.header("Cache-Control", "private, no-store")
  c.header("Referrer-Policy", "no-referrer")
  return c.redirect(Url, 302)
})
```

`CanReadParent` applies the same rule as reading the invoice, contract or record the file belongs to. Signing with the AWS SDK is local (no network call).

Other stacks: Laravel `Storage::temporaryUrl($key, now()->addMinutes(5), ['ResponseContentDisposition' => …])`; Nginx `X-Accel-Redirect` to an internal location when files live on the VPS disk.

## Verify

- [ ] `[M]` An anonymous `GET` on the bucket URL of a stored file returns 403.
- [ ] `[M]` Another tenant's `FileId` returns 404 and signs nothing.
- [ ] `[M]` A signed URL stops working after its lifetime.
- [ ] `[S]` No column, log line or cached response contains `X-Amz-Signature`.
- [ ] `[S]` The email link signed in 3 days later still works for an authorised user and fails for a revoked one.
- [ ] `[A]` Downloads of ID scans appear in the audit log.

## Pitfalls

- **Storing the signed URL on the row** → expired links or, with long lifetimes, permanent public links → store `FileId`, sign on read.
- **Signing before the permission check** → anyone with an id gets the file → load with tenant filter, check, then sign.
- **7-day URLs in emails** → forwarded links work for a week → app route that re-checks.
- **Inline `Content-Type` from the upload** → stored XSS on the bucket domain → fixed disposition and detected type.

## Related

`backend/files/uploads.md` · `backend/auth/rbac.md` · `backend/data/multi-tenancy.md` · `backend/data/audit-log.md` · `security/headers-cors-csrf.md` · `security/personal-data.md`
