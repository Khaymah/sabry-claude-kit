# Uploaded files on the VPS disk

- **Situation:** "keep the uploads on the server, no S3", a client who refuses a cloud bucket, files under `/srv/app/shared/uploads`, private documents served by Nginx, "uploads disappeared after the deploy", the disk filling with images, moving from local files to object storage later.
- **Skip when:** the project already uploads to object storage (`backend/files/uploads.md`, `backend/files/signed-urls-storage.md`); more than one app server needs the files (local disk cannot be shared safely: use object storage, `devops/object-storage-s3.md`).
- **Decision:** files live on a separate mounted volume at `/srv/app/shared/uploads`, under the same key as the bucket design (`tenants/<TenantId>/<Purpose>/<FileId>`), written by streaming to a temp file on that volume with a byte cap, checked by content, then renamed into place; they are served only through an app route that checks the `Files` row and answers with `X-Accel-Redirect` to an `internal` Nginx location, backed up nightly with versioning, and moved to object storage by a plain copy when a second server arrives.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One server, few files: shared directory outside releases, generated keys, auth-checked serving, nightly versioned backup |
| Standard | Paying client: separate volume, streaming cap, `X-Accel-Redirect`, temp sweep, per-tenant quota, disk alerts on the volume |
| Advanced | Large or growing: move to object storage (same keys), or a second copy synced to a bucket while still serving from disk |

## Rules

### Minimum — always, never cut

- Files are under `/srv/app/shared/uploads`, never inside a release directory; both blue/green slots see the same path (`devops/deploy-zero-downtime.md`), and the unit's `ReadWritePaths=/srv/app/shared` is the only writable place.
- The key is built by the server from `TenantId`, `Purpose` and a generated `FileId`; nothing from the request (file name, path, extension) ever becomes part of a path. The original name lives only in `Files.OriginalName`.
- One `Files` row per file with the columns of `backend/files/uploads.md`; every read loads the row by `(TenantId, Id)` first. Another tenant's or a missing id is `404 FILE_NOT_FOUND`.
- The upload directory is never a Nginx `root`; it is reachable only through `location /_protected/ { internal; }`, so a guessed URL returns `404`.
- Uploads are backed up nightly with versioning (`restic` or `rclone copy` to a versioned bucket, never `sync` with deletes), from the same night as the database dump (`devops/backups-restore.md`).

### Standard — adds

- A separate block-storage volume mounted at `/srv/app/shared/uploads` (in `/etc/fstab` with `nofail` and `noexec,nosuid,nodev`), so a flood of uploads fills that volume and never the root disk where Postgres writes.
- The upload route streams the body to `uploads/.tmp/<FileId>` on the same volume, counts bytes and stops at the limit, detects the type from the first bytes, `fsync`s, then `rename`s into the final key (atomic on one filesystem) and `fsync`s the target directory, so a power loss cannot undo the rename after the `Files` row commits. A declared `Content-Length` over the limit gets `413` before reading.
- Directories `app:www-data` with mode `2750` (setgid, so new subdirectories keep the group), files `0640`: the app writes, Nginx reads, nobody else.
- `systemd-tmpfiles` removes `.tmp` files older than one day; the orphan job of `backend/files/uploads.md` removes files whose row is gone and rows whose file is missing are reported.
- Per-tenant storage is reserved with the real size in the same transaction as the `Files` row, after streaming and before the response (`backend/reliability/quotas-soft-limits.md`); a refusal deletes the file. The disk alert of `devops/monitoring-logs.md` also watches this mount.

### Advanced — adds

- Moving to object storage (`devops/object-storage-s3.md` for the bucket and keys): `rclone copy` the tree to the bucket under the same keys, switch the `Storage.Backend` setting, re-copy the difference, keep the disk copy read-only for 30 days.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client streams 50 MB with chunked encoding (no `Content-Length` to check) | Bytes are counted while streaming; past 20 MB the write stops, the temp file is deleted, response `413 PAYLOAD_TOO_LARGE` |
| Download id `../../etc/passwd` or `%2e%2e` | Not a UUID: `404 FILE_NOT_FOUND` before any path is built; keys never come from input |
| Tenant B requests tenant A's file id | The row lookup by `(TenantId, Id)` finds nothing: `404 FILE_NOT_FOUND`, no `X-Accel-Redirect` header is sent |
| Someone opens `https://site/_protected/tenants/…` directly | `internal` location: Nginx answers `404` |
| `invoice.pdf` that is really HTML | Type detected from bytes is not in the allow-list: `400 FILE_NOT_ALLOWED`, temp file removed; served files also carry `nosniff` and `Content-Disposition: attachment` |
| Upload connection drops halfway | The stream errors, the temp file is removed; if the process crashed, `systemd-tmpfiles` removes it after a day; no `Files` row exists |
| Volume full (`ENOSPC`) during a write | Temp file removed, `503 OVERLOADED` with `Retry-After: 300`, the disk alert already fired at 80%; Postgres on the root disk keeps writing |
| Data at 100×: 2 million files, 400 GB | Lookups go by key (ext4 indexes large directories), never by listing; lists come from the `Files` table with a `(TenantId, Purpose, CreatedAt)` index; restic backs up only new chunks; past one volume or one server, move to object storage |
| Twice / parallel: the same file uploaded twice by a double click | Two `FileId`s and two files; the one never attached to a record is removed by the orphan job; nothing is overwritten because every key is new |
| Deploy switches slots during an upload | The upload finishes on the old instance (drain) into the shared volume; the new instance serves it |

## Example — Standard, Bun + Hono + Nginx

```ts
import { open, rename, rm, mkdir } from "node:fs/promises"
import { join, dirname } from "node:path"
import { fileTypeFromBuffer } from "file-type"

const Root = "/srv/app/shared/uploads"
const MaxBytes = 20 * 1024 * 1024
const Allowed = ["application/pdf", "image/jpeg", "image/png", "image/webp"]

App.post("/api/v1/uploads", async (c) => {
  const Ctx = c.get("Ctx")
  const Declared = Number(c.req.header("content-length") ?? 0)
  if (Declared > MaxBytes) throw new AppError("PAYLOAD_TOO_LARGE", 413)
  const Name = (c.req.query("Name") ?? "").slice(0, 200)
  if (!c.req.raw.body || Name.length === 0) throw new AppError("VALIDATION_FAILED", 400, { Name: "required" })
  const Id = uuidv7()
  const Key = `tenants/${Ctx.TenantId}/Document/${Id}`
  const Tmp = join(Root, ".tmp", Id)
  const Handle = await open(Tmp, "wx", 0o640)
  const Head: Uint8Array[] = []
  let Size = 0
  let Final: string | null = null
  try {
    for await (const Chunk of c.req.raw.body) {
      if (Size < 4100) Head.push(Chunk)
      Size += Chunk.byteLength
      if (Size > MaxBytes) throw new AppError("PAYLOAD_TOO_LARGE", 413)
      await Handle.write(Chunk)
    }
    await Handle.sync()
    await Handle.close()
    const Type = await fileTypeFromBuffer(Buffer.concat(Head).subarray(0, 4100))
    if (!Type || !Allowed.includes(Type.mime)) throw new AppError("FILE_NOT_ALLOWED", 400)
    await mkdir(dirname(join(Root, Key)), { recursive: true, mode: 0o750 })
    await rename(Tmp, join(Root, Key))
    Final = join(Root, Key)
    const Dir = await open(dirname(Final), "r")
    try { await Dir.sync() } finally { await Dir.close() }
    await db.transaction(async (Tx) => {
      await ReserveStorage(Tx, Ctx.TenantId, Size)
      await Tx.insert(Files).values({ Id, TenantId: Ctx.TenantId, OwnerId: Ctx.UserId, Purpose: "Document", StorageKey: Key, MimeType: Type.mime, SizeBytes: Size, OriginalName: Name, Status: "Ready" })
    })
    return c.json({ FileId: Id }, 201)
  } catch (Err) {
    await Handle.close().catch(() => {})
    await rm(Final ?? Tmp, { force: true })
    if ((Err as { code?: string }).code === "ENOSPC") throw new AppError("OVERLOADED", 503, { RetryAfter: 300 })
    throw Err
  }
})

App.get("/api/v1/files/:Id", async (c) => {
  const Ctx = c.get("Ctx")
  const Id = c.req.param("Id")
  if (!IsUuid(Id)) throw new AppError("FILE_NOT_FOUND", 404)
  const [Row] = await db.select({ StorageKey: Files.StorageKey, MimeType: Files.MimeType, OriginalName: Files.OriginalName, OwnerId: Files.OwnerId })
    .from(Files).where(and(eq(Files.TenantId, Ctx.TenantId), eq(Files.Id, Id), eq(Files.Status, "Ready")))
  if (!Row || !CanReadFile(Ctx, Row)) throw new AppError("FILE_NOT_FOUND", 404)
  return c.body(null, 200, {
    "X-Accel-Redirect": `/_protected/${Row.StorageKey}`,
    "Content-Type": Row.MimeType,
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(Row.OriginalName)}`,
    "Cache-Control": "private, no-store",
  })
})
```

```nginx
location /_protected/ {
    internal;
    alias /srv/app/shared/uploads/;
    add_header X-Content-Type-Options nosniff always;
    add_header Content-Security-Policy "default-src 'none'; sandbox" always;
}
```

The upload route sits under Nginx's `/api/v1/uploads` location with `proxy_request_buffering off` and its own `client_max_body_size` (`devops/nginx-tls.md`). The quota reservation and the `Files` row commit in one transaction after the rename; if it fails (quota refused, insert error) the renamed file is deleted, and a crash in between leaves a file without a row that the orphan job removes; the reverse order would leave rows pointing at nothing. `ReserveStorage(Tx, TenantId, Bytes)` is the atomic storage counter of `backend/reliability/quotas-soft-limits.md` and raises `402 PLAN_LIMIT_REACHED`; on disk the size is known only after streaming, so the reservation is taken once with the real size. Provisioning: `install -d -o app -g www-data -m 2750 /srv/app/shared/uploads /srv/app/shared/uploads/.tmp`. Other stacks: Laravel `Storage::disk('local')` plus `X-Accel-Redirect` in a controller; Next.js route handlers do the same check then redirect internally.

## Verify

- [ ] `[M]` `curl -I https://site/_protected/tenants/<real key>` returns `404`; the app route returns the file with `Content-Disposition: attachment` and `nosniff`.
- [ ] `[M]` A file id from another tenant returns `404`; `../` ids return `404`.
- [ ] `[S]` `findmnt /srv/app/shared/uploads` shows a separate device with `noexec,nosuid,nodev`.
- [ ] `[S]` A 25 MB upload gets `413` and leaves nothing in `.tmp`.
- [ ] `[S]` Restore last night's uploads backup to a scratch path; a random `Files` row's key exists there.

## Pitfalls

- **Uploads inside the release directory** → gone after the next deploy → `/srv/app/shared`.
- **Nginx `root` on the uploads directory** → every private file public to whoever guesses a name → `internal` plus `X-Accel-Redirect`.
- **Buffering the whole body in memory** (`await c.req.arrayBuffer()`) → 20 parallel 20 MB uploads cost 400 MB RAM → stream to disk.
- **Temp files in `/tmp`** → `rename` across filesystems fails or copies; `PrivateTmp` hides them → temp on the same volume.

## Related

`backend/files/uploads.md` · `backend/files/signed-urls-storage.md` · `devops/object-storage-s3.md` · `security/path-traversal-zip-slip.md` · `devops/backups-restore.md` · `devops/disk-full-runbook.md` · `backend/reliability/quotas-soft-limits.md`
