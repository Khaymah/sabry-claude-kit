# Virus scanning of uploads

- **Situation:** users upload documents other users will download (attachments, CVs, contracts, supplier invoices, shared files), a client or auditor asks "do you scan uploads?", ClamAV setup, the EICAR test, "the scanner was down and files went through", password-protected ZIPs, files uploaded before scanning existed.
- **Skip when:** uploads are only images served as re-encoded variants (the original is never served back), or files are never shown to anyone but their uploader. Upload flow, type checks and limits: `backend/files/uploads.md`; hostile parsers, polyglots and separate download domain: `security/file-upload-attacks.md`; archives: `security/path-traversal-zip-slip.md`.
- **Decision:** a file that will be served as uploaded is not `Ready` until a job has streamed the exact bytes we will serve (the server-owned copy) to `clamd` over `INSTREAM` and got `OK`; the file moves `Scanning → Ready | Infected | ScanFailed` by conditional updates, fails closed on any scanner error, size limit or timeout, and an infected file is quarantined and never downloadable. Statuses, codes and limits are defaults when the project has none; a scanning service the project already uses wins. Fail-closed, scanning the served bytes and tenant-scoped access are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Files from one user are downloaded by others: scan before `Ready`, fail closed |
| Standard | Production: quarantine, retries, signature freshness alert, encrypted-archive policy, backfill of old files |
| Advanced | Regulated or high-risk data: second engine or commercial API, rescans after signature updates, scan reports for audits |

## Rules

### Minimum — always, never cut

- Scan the bytes that will be served: after `complete`, the file is copied to the server-owned key (`security/file-upload-attacks.md`), and that copy is scanned; a presigned `PUT` still valid for the upload key cannot swap content after the scan.
- Fail closed: `Ready` only on an explicit `stream: OK`; a connection error, timeout, `size limit exceeded`, empty reply or unknown reply is never clean.
- Downloads and previews of a file that is not `Ready` are refused: its uploader sees the status (`409 FILE_NOT_READY` with `Status` in `Details`); anyone else gets `404 FILE_NOT_FOUND`.
- `clamd`'s `StreamMaxLength`, `MaxFileSize` and `MaxScanSize` are set explicitly above the largest allowed upload in `clamd.conf`; never rely on version defaults.
- Scanning runs in a job, never in the upload request; the job loads the file by `(TenantId, Id)`.

### Standard — adds

- Infected: the object moves to a `quarantine/` prefix no download route reads, the row becomes `Infected` with the signature name, the uploader sees "blocked by virus scan", and a security event is written (`security/security-events.md`) with tenant, user and signature, never the file.
- Scanner errors retry with backoff (5 attempts over ~30 minutes), then `ScanFailed` with an alert; staff can rescan after fixing `clamd`.
- `freshclam` runs as its service; an alert fires when the signature database is older than 48 hours (`sigtool --info` or the `VERSION` command's date).
- Encrypted archives and documents cannot be scanned: `AlertEncrypted yes` in `clamd.conf` makes them `Infected` with a `Heuristics.Encrypted` signature, shown to the user as "password-protected files are not accepted".
- Scan concurrency per worker stays below `clamd`'s `MaxThreads`; `clamd` needs ~1.5 GB RAM for signatures and briefly double during reload unless `ConcurrentDatabaseReload no` (scans then pause during reload).
- Files that existed before scanning was introduced are scanned by a backfill job in keyset chunks; the owner decides whether they stay downloadable until scanned (state the risk).

### Advanced — adds

- A second engine or a commercial scanning API for high-risk purposes, both required to pass.
- Files uploaded in the last 7 days are rescanned after each signature update; a newly detected one is quarantined and its downloaders listed from the download audit.

## Edge cases

| Case | Expected behaviour |
|---|---|
| EICAR test file uploaded as `report.pdf` | Detected type is not PDF → `400 FILE_NOT_ALLOWED` at `complete`; uploaded where the purpose allows plain text (or inside an allowed ZIP) → `Infected` (`Eicar-Test-Signature`), quarantined, never downloadable |
| `clamd` is down for 20 minutes | Scans retry; files stay `Scanning`, their uploaders see "checking", nobody downloads them; after 5 failed attempts `ScanFailed` and an alert; never `Ready` |
| 80 MB file with `StreamMaxLength` left at a lower value | `clamd` answers `INSTREAM size limit exceeded` or closes the stream → `ScanFailed`, alert to raise the limit; not clean |
| Password-protected ZIP | `Heuristics.Encrypted.Zip` → `Infected` with the "password-protected not accepted" message |
| Uploader re-`PUT`s different bytes to the upload key after `complete` | Ignored: the scanned and served object is the server-owned copy |
| Attacker: tenant B requests download of tenant A's quarantined file id | `404 FILE_NOT_FOUND`; quarantine keys are never signed |
| Signature database 5 days old because `freshclam` lost network | Freshness alert; scans continue (old signatures still catch known malware) and the alert stays until updated |
| Old rows: 200,000 files uploaded before scanning existed | Backfill in chunks of 500 by `Id`, at a rate below `MaxThreads`; infected ones quarantined and their owners and downloaders listed |
| Data at 100×: 50 uploads/s averaging 5 MB | 250 MB/s exceeds one `clamd`; scan queue with fixed concurrency, `clamd` on its own server (TCP socket on a private network), more instances behind the queue; files wait as `Scanning`, the alert is on oldest waiting scan |
| Twice / parallel: the scan job delivered twice for one file | Both may scan; the result is written by `UPDATE … WHERE "Status" = 'Scanning'`, so the first wins and the second changes nothing |

## Example — Standard, Bun + clamd

```ts
import { connect } from "node:net"
import { once } from "node:events"

export function ClamScan(Source: AsyncIterable<Uint8Array>, SocketPath = "/var/run/clamav/clamd.ctl", TimeoutMs = 120_000) {
  return new Promise<string>((Resolve, Reject) => {
    const Socket = connect(SocketPath)
    const Reply: Buffer[] = []
    Socket.setTimeout(TimeoutMs, () => Socket.destroy(new Error("CLAMD_TIMEOUT")))
    Socket.on("data", (D: Buffer) => Reply.push(D))
    Socket.on("error", Reject)
    Socket.on("close", () => Resolve(Buffer.concat(Reply).toString("utf8").replaceAll("\0", "").trim()))
    Socket.on("connect", async () => {
      try {
        Socket.write("zINSTREAM\0")
        for await (const Part of Source) {
          for (let At = 0; At < Part.length; At += 65_536) {
            const Slice = Part.subarray(At, At + 65_536)
            const Length = Buffer.alloc(4)
            Length.writeUInt32BE(Slice.length)
            Socket.write(Length)
            if (!Socket.write(Slice)) await once(Socket, "drain")
          }
        }
        Socket.write(Buffer.alloc(4))
      } catch (Err) {
        Socket.destroy(Err as Error)
      }
    })
  })
}

export async function ScanFile(TenantId: string, FileId: string) {
  const File = await LoadFile(TenantId, FileId)
  if (!File || File.Status !== "Scanning") return
  const Reply = await ClamScan(Storage.Stream(File.StorageKey))
  const Found = /^stream: (.+) FOUND$/.exec(Reply)
  if (Reply === "stream: OK") return SetScanResult(TenantId, FileId, "Ready", null)
  if (Found) {
    await Storage.Move(File.StorageKey, `quarantine/${TenantId}/${FileId}`)
    await db.insert(SecurityEvents).values({ Event: "File.Infected", At: new Date(), TenantId, ActorId: File.OwnerId, Details: { FileId, Signature: Found[1].slice(0, 256) } })
    return SetScanResult(TenantId, FileId, "Infected", Found[1])
  }
  throw new AppError("SCAN_FAILED", 503, { Reply: Reply.slice(0, 200) })
}

const SetScanResult = (TenantId: string, FileId: string, Status: "Ready" | "Infected", Signature: string | null) =>
  db.update(Files).set({ Status, ScanSignature: Signature, ScannedAt: sql`now()` })
    .where(and(eq(Files.TenantId, TenantId), eq(Files.Id, FileId), eq(Files.Status, "Scanning")))
```

`INSTREAM` takes chunks prefixed by a 4-byte big-endian length and ends with a zero-length chunk; `clamd` replies `stream: OK`, `stream: <Signature> FOUND` or an error, then closes. Any thrown error (socket, timeout, unknown reply) fails the job, which retries and finally sets `ScanFailed`. `/var/run/clamav/clamd.ctl` is the Debian/Ubuntu `clamav-daemon` socket; check `LocalSocket` in `clamd.conf`. A job has no request context for `LogSecurityEvent` (`security/security-events.md`), so it writes the `SecurityEvents` row directly with the uploader as actor.

Other stacks: the `clamscan` npm package (`NodeClam`, `scanStream`) wraps the same protocol; Python `clamd`; managed alternatives where the storage provider offers scanning (results still decide `Ready`).

## Verify

- [ ] `[M]` The EICAR string uploaded as an allowed text attachment ends `Infected` and its download returns `404`/`409`.
- [ ] `[M]` With `clamd` stopped, a new upload never reaches `Ready`.
- [ ] `[S]` A file over `StreamMaxLength` ends `ScanFailed`, not `Ready`.
- [ ] `[S]` Signature age alert fires when `freshclam` is stopped for 2 days (clock injected).
- [ ] `[A]` A rescan after a signature update quarantines a newly detected test file and lists who downloaded it.

## Pitfalls

- **Treating "no FOUND in the reply" as clean** → scanner errors and size limits pass files through → only `stream: OK` is clean.
- **Scanning the upload key, serving another** → content swapped after the scan → scan the server-owned copy.
- **`clamscan` CLI per file** → loads all signatures each time (seconds and ~1 GB per scan) → `clamd` daemon.

## Related

`backend/files/uploads.md` · `security/file-upload-attacks.md` · `security/path-traversal-zip-slip.md` · `security/security-events.md` · `backend/files/signed-urls-storage.md` · `backend/reliability/background-jobs.md`
