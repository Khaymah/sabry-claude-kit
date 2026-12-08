# File I/O and streaming on the server (Bun)

- **Situation:** files stored on the VPS disk instead of object storage, an upload endpoint that reads the whole file into memory, `readFileSync` of a big CSV, serving stored files from Bun, video or PDF downloads that need `Range`, half-written files after a crash, temp files filling `/tmp`, "the server freezes while saving a 500 MB file".
- **Skip when:** the storage layout, keys, `Files` row, permissions, backups and Nginx location (`devops/local-disk-file-storage.md` owns them; this file is the streaming and I/O mechanics inside Bun); files go straight to object storage with presigned URLs (`backend/files/uploads.md` default; nothing passes through Bun); streaming generated CSVs or PDFs to the client (`backend/api/file-downloads.md`); memory limits in general (`quality/performance/memory.md`); archives (`security/path-traversal-zip-slip.md`).
- **Decision:** bytes on disk are moved as streams with a bound at every step: request bodies are read chunk by chunk into a temp file on the same volume (counting bytes against a per-route cap and hashing as they pass), flushed with `fsync`, renamed into place with the directory `fsync`ed, and only then recorded in the database; files are served by Nginx (`X-Accel-Redirect` after our permission check) or by `Bun.file` with `Range` support, never read whole into memory; disk-heavy work per instance is capped. Caps and paths are defaults when the project has none; random server-side names, the permission check before the first byte, and cleanup of partial files are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any file that passes through Bun: streamed, size-capped, random names, no `*Sync` calls on request paths |
| Standard | Files stored on the VPS: temp + `fsync` + rename, orphan cleanup, Nginx serving with `X-Accel-Redirect`, concurrency cap |
| Advanced | Large media or many uploads: `Range` downloads, resumable uploads, separate volume and I/O metrics, checksums verified on read |

## Rules

### Minimum — always, never cut

- Never `await c.req.arrayBuffer()`, `c.req.blob()`, `c.req.parseBody()` or `formData()` for a file that can exceed 1 MB: each buffers the whole body. Large files are sent as a raw body (`PUT` with `application/octet-stream`) and read with `for await (const Chunk of c.req.raw.body)`.
- Every byte path has a cap: Nginx `client_max_body_size` on the upload location, Bun's `maxRequestBodySize` (default 128 MB) set to the largest route's cap, a declared `Content-Length` over the cap rejected before reading, and a byte counter in the loop that stops at the route's own cap with `413 PAYLOAD_TOO_LARGE`.
- No `readFileSync`, `writeFileSync` or `existsSync` on request paths; `Bun.file(Path).stream()` or `fs/promises` instead (`quality/performance/event-loop-cpu.md`).
- File names on disk are generated (`tenants/<TenantId>/<Purpose>/<FileId>`, `devops/local-disk-file-storage.md`), never taken from the user; the original name lives in the database row only. A path built for reading is resolved and checked to stay under the storage root.
- The permission and tenant check happens before the first byte is read or sent; another tenant's file id is `404 FILE_NOT_FOUND`.
- Storage lives outside the web root and outside `/tmp` (which systemd's `PrivateTmp` or a reboot may clear), on its own volume when possible (`devops/disk-full-runbook.md`).

### Standard — adds

- Writes go to `uploads/.tmp/<FileId>` on the same volume, opened with `wx` and mode `0640` (Nginx reads through the group); after the last chunk: `fsync`, close, `rename` to the final key (atomic on one filesystem), `fsync` the target directory so the rename survives power loss; then the database row is inserted. On any error the temp file is removed.
- A crash between rename and insert leaves an unreferenced file; `systemd-tmpfiles` removes `.tmp` files older than a day and the orphan job removes files with no row (`devops/local-disk-file-storage.md`).
- Content type is decided from the first 16+ bytes (magic numbers, buffered across chunks: the first chunk can be 1 byte) and checked against the route's allow-list; a mismatch is `400 FILE_NOT_ALLOWED` (`security/file-upload-attacks.md`).
- The SHA-256 is computed while streaming (`Bun.CryptoHasher`) and stored, for dedupe and integrity checks.
- Downloads of private files: Bun checks permission and answers with `X-Accel-Redirect: /_protected/<key>` to an `internal` Nginx location, so Nginx streams the bytes (sendfile, `Range`, slow clients) and Bun is free.
- At most N concurrent large uploads per instance (default 4); the next gets `503 OVERLOADED` with `Retry-After` before reading its body.
- Disk full (`ENOSPC`) mid-write removes the temp file and returns `503 OVERLOADED` with `Retry-After: 300`; the volume's disk alert normally fires long before.

### Advanced — adds

- `Range` requests served by Bun when Nginx is not in front: parse one `bytes=a-b` range, answer `206` with `Bun.file(Path).slice(a, b + 1)`, `416` for an invalid range; multiple ranges are not supported (answer the full file or `416`).
- Resumable uploads (tus or chunked `PUT` with offsets) for files over 100 MB on mobile networks.
- I/O metrics per volume (await time, utilisation); uploads move to object storage when the disk becomes the bottleneck.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 2 GB upload to a route capped at 50 MB, no `Content-Length` (chunked) | Counter stops at 50 MB + 1 byte, temp file removed, `413 PAYLOAD_TOO_LARGE`; memory stays at one chunk |
| Upload interrupted at 70% (client disconnect) | The body stream errors, the temp file is removed, no row is inserted; the client retries from zero (or resumes, Advanced) |
| Process killed after `rename`, before the database insert | Orphan file with no row; the daily cleanup deletes it after a day; nothing references it |
| Power loss right after "upload complete" | File and directory were `fsync`ed before the row was inserted: a recorded file is complete and present; an unrecorded one is an orphan the cleanup removes |
| Attacker sends `Filename: ../../etc/passwd` or a name with NUL bytes | Ignored for the path (generated name); stored as display text after length and character validation |
| Attacker requests another tenant's file id, or a path-like id (`../../etc/passwd`) | Not a UUID, or no row for `(TenantId, Id)`: `404 FILE_NOT_FOUND` before any path is built; no `X-Accel-Redirect` is sent |
| Disk fills during a write | `ENOSPC` → temp file removed, `503 OVERLOADED` with `Retry-After: 300`; other requests unaffected; the volume alert had fired earlier |
| `Range: bytes=0-` on a 300 MB video | `206` streamed from disk by Nginx (or `Bun.file().slice`), never read whole |
| Data at 100×: 200 concurrent 50 MB uploads on a 4 GB VPS | Concurrency cap 4 per instance: 4 stream at a few KB of buffer each, the rest get `503 OVERLOADED` with `Retry-After`; RSS flat; disk throughput the limit, not memory |
| Twice / parallel: the client retries the same upload after a timeout | Each attempt writes its own temp file and `FileId`; the second completed one is deduped by `(TenantId, Sha256)` if the feature dedupes, else two rows (the client's idempotency key decides, `backend/reliability/idempotency.md`) |

## Example — Standard, Bun + Hono

```ts
import { open, rename, rm, mkdir } from "node:fs/promises"
import { join, dirname } from "node:path"

const Root = "/srv/app/shared/uploads"
const UploadSlots = { InUse: 0, Max: 4 }
const TooLarge = () => new AppError("PAYLOAD_TOO_LARGE", 413)
const NotAllowed = () => new AppError("FILE_NOT_ALLOWED", 400)

export async function StreamToFile(Body: ReadableStream<Uint8Array>, Key: string, MaxBytes: number) {
  const Final = join(Root, Key)
  const Tmp = join(Root, ".tmp", crypto.randomUUID())
  const Hasher = new Bun.CryptoHasher("sha256")
  let Size = 0
  let Head: Uint8Array | null = new Uint8Array(0)
  const Handle = await open(Tmp, "wx", 0o640)
  try {
    for await (const Chunk of Body) {
      Size += Chunk.byteLength
      if (Size > MaxBytes) throw TooLarge()
      if (Head) {
        Head = Buffer.concat([Head, Chunk]).subarray(0, 16)
        if (Head.byteLength === 16) {
          if (!AllowedMagic(Head)) throw NotAllowed()
          Head = null
        }
      }
      Hasher.update(Chunk)
      await Handle.write(Chunk)
    }
    if (Head && !AllowedMagic(Head)) throw NotAllowed()
    await Handle.sync()
    await Handle.close()
    await mkdir(dirname(Final), { recursive: true, mode: 0o750 })
    await rename(Tmp, Final)
    const Dir = await open(dirname(Final), "r")
    await Dir.sync().finally(() => Dir.close())
    return { Size, Sha256: Hasher.digest("hex") }
  } catch (Err) {
    await Handle.close().catch(() => {})
    await rm(Tmp, { force: true })
    if ((Err as { code?: string }).code === "ENOSPC") throw new AppError("OVERLOADED", 503, { RetryAfter: 300 })
    throw Err
  }
}

FilesRoutes.put("/files", Auth, async (c) => {
  const MaxBytes = 50 * 1024 * 1024
  if (Number(c.req.header("content-length") ?? 0) > MaxBytes) throw TooLarge()
  if (UploadSlots.InUse >= UploadSlots.Max) throw new AppError("OVERLOADED", 503, { RetryAfter: 10 })
  const Body = c.req.raw.body
  if (!Body) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "File", Code: "required" }])
  const User = c.get("User")
  const Id = uuidv7()
  const Key = `tenants/${User.TenantId}/Document/${Id}`
  UploadSlots.InUse++
  try {
    const Saved = await StreamToFile(Body, Key, MaxBytes)
    await db.insert(Files).values({ Id, TenantId: User.TenantId, StorageKey: Key, SizeBytes: Saved.Size, Sha256: Saved.Sha256, OriginalName: CleanName(c.req.header("X-File-Name")) })
    return c.json({ FileId: Id }, 201)
  } finally {
    UploadSlots.InUse--
  }
})
```

```nginx
location /api/v1/files { client_max_body_size 50m; proxy_request_buffering off; proxy_pass http://127.0.0.1:3000; }
location /_protected/ { internal; alias /srv/app/shared/uploads/; }
```

Downloads load the `Files` row by `(TenantId, Id)` and answer `X-Accel-Redirect: /_protected/<StorageKey>` exactly as `devops/local-disk-file-storage.md` shows. `proxy_request_buffering off` lets the body stream to Bun instead of Nginx spooling it to its own temp file first. `CleanName` caps the display name at 255 characters and strips control characters; `AllowedMagic` follows `security/file-upload-attacks.md`. A plain `for await` loop with `await Handle.write` gives natural backpressure; test any stream adapter (`pipeline` into a file stream) on your Bun version before relying on it. `UploadSlots` is per process: the check and the increment run with no `await` between them, and behind several instances each has its own cap.

Other stacks: Node uses the same loop or `stream.pipeline` with `fs.createWriteStream`; Laravel `Storage::putFileAs` with streams; Go `io.Copy` with `http.MaxBytesReader`.

## Verify

- [ ] `[M]` `grep -rnE "arrayBuffer\(\)|parseBody\(|formData\(\)|readFileSync|writeFileSync" src/` finds nothing on file routes.
- [ ] `[M]` Uploading 60 MB to a 50 MB route returns `413` and leaves no file in the storage directory.
- [ ] `[S]` Killing the process mid-upload leaves only a `.tmp/<FileId>` file that `systemd-tmpfiles` removes after a day.
- [ ] `[S]` Process RSS stays within ~50 MB of idle while uploading a 500 MB file.
- [ ] `[S]` `curl -I` on a download shows the file served by Nginx (`X-Accel-Redirect` not visible to the client), and another tenant's id returns `404`.
- [ ] `[A]` `curl -r 0-99` on a video returns `206` with 100 bytes.

## Pitfalls

- **`await c.req.parseBody()` for uploads** → the whole file in memory, OOM under parallel uploads → raw body stream.
- **Writing directly to the final path** → half files look complete after a crash → temp, `fsync`, rename.
- **User-supplied file names on disk** → path traversal and overwrites → generated names.
- **Bun serving every download** → event loop busy with slow clients → Nginx `X-Accel-Redirect`.

## Related

`devops/local-disk-file-storage.md` · `backend/files/uploads.md` · `backend/api/file-downloads.md` · `quality/performance/memory.md` · `security/file-upload-attacks.md` · `security/path-traversal-zip-slip.md` · `devops/disk-full-runbook.md` · `devops/nginx-tls.md`
