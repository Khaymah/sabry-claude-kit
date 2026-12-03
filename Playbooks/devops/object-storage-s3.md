# Object storage buckets (S3, R2, Spaces, MinIO)

- **Situation:** set up a bucket for uploads, "R2 or S3 or Spaces", which keys the app gets, CORS error on direct upload from the browser, the storage bill grows with nothing visible, "is the bucket public?", presigned upload fails with a signature or checksum error after an SDK update, backing up the bucket.
- **Skip when:** the upload and download flow in the app: `backend/files/uploads.md` and `backend/files/signed-urls-storage.md`; database and file backups as a whole: `devops/backups-restore.md`. Files kept on the VPS disk only: no bucket involved.
- **Decision:** one private bucket per environment (`<client>-prod-files`, `<client>-staging-files`), public assets in a separate bucket; one access key per app per environment limited to that bucket's object actions; CORS limited to the app's origins and methods; lifecycle rules abort incomplete multipart uploads after 1 day and expire `tmp/` after 2 days; the `Files` table is the index of what exists, never a bucket listing; a nightly copy goes to another provider. Bucket names, prefixes and days are defaults when the project has none; private buckets and keys scoped to one bucket are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any bucket with user files: private, one scoped key, CORS by origin, server-built keys |
| Standard | Production: lifecycle rules, nightly copy to a second provider, orphan sweep, separate staging bucket and key, cost alert |
| Advanced | Large volume or regulated data: object lock, per-tenant encryption keys, CDN with signed cookies, region pinned by contract |

## Rules

### Minimum — always, never cut

- Buckets with user files are private, with the provider's "block public access" on where it exists; a public prefix is never used for "just the thumbnails".
- The app key can `s3:GetObject` (which also covers `HEAD`), `s3:PutObject` and `s3:DeleteObject` on its own bucket only; no account-wide or admin key in `/etc/app/app.env`. Backups use a different key (`devops/backups-restore.md`).
- Object keys are built by the server: `tenants/<TenantId>/<Purpose>/<FileId>` (`backend/files/signed-urls-storage.md`); never a client-provided path or name.
- Endpoint, region and bucket names are non-secret settings; access keys are secrets in the environment (`security/secrets.md`), validated at boot.
- CORS on the bucket allows only the app's origins, only `PUT` and `GET`, only the headers the presigned upload signs, and exposes `ETag`.
- Staging and previews use their own bucket and key; a staging key cannot read the production bucket.

### Standard — adds

- Lifecycle: `AbortIncompleteMultipartUpload` after 1 day for the whole bucket; `tmp/` (unconfirmed uploads, generated exports) expires after 2 days.
- Usage per tenant comes from `SUM("SizeBytes")` over `Files`, not from listing the bucket. A weekly orphan sweep, with a key that adds `s3:ListBucket` on this bucket, pages `ListObjectsV2` per tenant prefix (1,000 keys a page), checks each page with one `WHERE "TenantId" = $1 AND "StorageKey" IN (…)` query, and deletes objects older than one day that have no `Files` row.
- A nightly `rclone copy` to a bucket at another provider (`devops/backups-restore.md`); versioning and object lock differ per provider, so check what yours offers before relying on it.
- A monthly cost check: storage GB, request counts and egress; egress-heavy media goes behind a CDN or to a provider without egress fees.
- The app's health check does not depend on storage (a storage blip must not take the API down); a separate probe alerts when a test `HeadObject` fails 3 times.
- With AWS SDK v3, set `requestChecksumCalculation` and `responseChecksumValidation` to `"WHEN_REQUIRED"` for non-AWS providers; newer SDK defaults add checksum headers that some S3-compatible services or presigned browser uploads reject.

### Advanced — adds

- Object lock (WORM) or a provider-side retention policy on the backup bucket only, never on the live bucket the app must delete from.
- Region recorded per bucket and fixed by contract where the client demands data residency; confirm the legal requirement with the owner's lawyer.
- CDN with signed cookies for private media at volume (`backend/files/signed-urls-storage.md` Advanced).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Someone sets the bucket public "to debug images" | The weekly unsigned `curl https://<bucket-endpoint>/tenants/…` gets `200` instead of `403` and alerts; the setting is reverted and the change logged |
| User edits the upload request to write `tenants/<other tenant>/…` | The key is built server-side from the session's `TenantId`; the client value is ignored; the other tenant's file id still answers `404` |
| App key leaks from a laptop | It reaches one bucket's objects, no bucket settings and no other bucket; rotate by adding a second key, deploying, deleting the first |
| Browser upload fails with a CORS error | The origin or a signed header (`content-type`) is missing from the bucket CORS rule; add exactly that, never `AllowedOrigins: ["*"]` |
| Presigned `PUT` rejected after an SDK upgrade (checksum or signature mismatch) | Checksum calculation set to `WHEN_REQUIRED`; the signed headers match what the browser sends |
| Large upload aborted at 80% | Its parts stay billed but invisible; the 1-day multipart abort rule removes them |
| Data at 100×: 5 million objects, 2 TB | No code lists the bucket to answer a request; `Files` lists through its `(TenantId, OwnerId, CreatedAt)` index (`backend/files/uploads.md`) and has a unique index on `(TenantId, StorageKey)`; the weekly sweep pages 1,000 keys per prefix with one `IN` query per page |
| Twice / parallel: the delete job runs twice for one file | `DeleteObject` on a missing key succeeds; the `Files` row is already gone or marked deleted; no error |
| Provider outage for 30 minutes | Uploads fail with a clear error and retry from the client; pages still load; the probe alerts; the nightly copy is the restore source if data is lost |
| MinIO on the same VPS as the only copy | Not a backup: the disk failure that loses the database loses the files; the nightly copy goes to another provider |

## Example — Standard, client and bucket setup

```ts
import { S3Client } from "@aws-sdk/client-s3"

let Client: S3Client | undefined

export function Storage() {
  Client ??= new S3Client({
    region: GetSetting("Storage.Region"),
    endpoint: GetSetting("Storage.Endpoint"),
    forcePathStyle: GetSetting("Storage.PathStyle") === "true",
    credentials: { accessKeyId: process.env.STORAGE_ACCESS_KEY_ID!, secretAccessKey: process.env.STORAGE_SECRET_ACCESS_KEY! },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  })
  return Client
}
```

```bash
set -euo pipefail
Bucket=acme-prod-files
Endpoint=https://ACCOUNT_ID.r2.cloudflarestorage.com
cat > /tmp/cors.json <<'JSON'
{"CORSRules":[{"AllowedOrigins":["https://app.example.com"],"AllowedMethods":["PUT","GET"],"AllowedHeaders":["content-type"],"ExposeHeaders":["ETag"],"MaxAgeSeconds":3600}]}
JSON
cat > /tmp/lifecycle.json <<'JSON'
{"Rules":[
 {"ID":"abort-multipart","Status":"Enabled","Filter":{"Prefix":""},"AbortIncompleteMultipartUpload":{"DaysAfterInitiation":1}},
 {"ID":"expire-tmp","Status":"Enabled","Filter":{"Prefix":"tmp/"},"Expiration":{"Days":2}}
]}
JSON
aws s3api put-bucket-cors --bucket "$Bucket" --cors-configuration file:///tmp/cors.json --endpoint-url "$Endpoint"
aws s3api put-bucket-lifecycle-configuration --bucket "$Bucket" --lifecycle-configuration file:///tmp/lifecycle.json --endpoint-url "$Endpoint"
aws s3api get-bucket-cors --bucket "$Bucket" --endpoint-url "$Endpoint"
```

Run the setup with an admin key from the owner's machine, never with the app key (which cannot change bucket settings). On AWS add `put-public-access-block` with all four flags `true`; on R2 and Spaces, scope the app token to the one bucket in the dashboard. `forcePathStyle` is `true` for MinIO and most self-hosted endpoints. `Storage.Region` is `auto` for R2. Other stacks: Bun's built-in `S3Client` (`import { S3Client } from "bun"`) presigns locally and is fine for new code; keep one client in the project, not both.

## Verify

- [ ] `[M]` Unsigned `curl -I` on a known object key returns `403`.
- [ ] `[M]` With the app key, `aws s3api list-buckets` and `get-bucket-cors` are denied; `put-object` to its own bucket works.
- [ ] `[M]` The staging key gets `403` on the production bucket.
- [ ] `[S]` `get-bucket-lifecycle-configuration` shows both rules; an aborted multipart upload is gone after 2 days.
- [ ] `[S]` The second-provider copy holds yesterday's new objects.
- [ ] `[A]` The backup bucket refuses deletion of an object inside its retention period.

## Pitfalls

- **One admin key everywhere** → a leak exposes every bucket and its settings → one scoped key per app and environment.
- **Listing the bucket to find a user's files** → slow, billed per request, leaks across prefixes → the `Files` table.
- **`AllowedOrigins: ["*"]`** → any site's scripts can read responses from presigned URLs that leak through a referrer or a log → app origins only.
- **No multipart abort rule** → paying for invisible parts forever → lifecycle rule.

## Related

`backend/files/uploads.md` · `backend/files/signed-urls-storage.md` · `devops/backups-restore.md` · `security/secrets.md` · `devops/staging-environment.md`
