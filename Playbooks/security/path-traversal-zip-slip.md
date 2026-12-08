# Archives: zip slip and zip bombs

- **Situation:** users upload a ZIP of photos or documents, bulk import from a ZIP, unpacking DOCX/XLSX (they are ZIPs), theme or plugin bundles, tar files from integrations, "extract the uploaded archive", a server filled its disk after one upload.
- **Skip when:** no archive from outside is ever opened. General path rules (ids not paths, `basename` plus prefix check): `security/injection.md`; upload flow and limits: `backend/files/uploads.md`; other malicious file types: `security/file-upload-attacks.md`.
- **Decision:** archives are never extracted by entry name and never with `unzip`/`tar -x`; a background job streams entries one by one, enforces entry count, per-entry and total uncompressed bytes counted from the actual output (not header claims) and a compression ratio, rejects unsafe names and special entries, and writes each accepted entry to storage under a generated key with its sanitised name kept only as metadata. The project's existing convention wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any archive input: streaming read, byte and count limits, no extraction by name |
| Standard | Production: job with timeout and memory cap, per-entry rows, partial-failure cleanup |
| Advanced | Public uploads at scale: sandboxed worker without network, nested archive policy, per-tenant quotas |

## Rules

### Minimum — always, never cut

- Read the archive as a stream (`fflate` `Unzip`, `yauzl`, `tar` with a filter); never call a shell tool and never write an entry to `path.join(Dir, Entry.name)`.
- Limits, from config with defaults: 1,000 entries, 50 MB per entry, 500 MB total uncompressed, ratio 100:1 per entry; counted from bytes actually produced, aborting the moment one is crossed → `422 ARCHIVE_REJECTED` with the reason.
- Entry names are metadata only: reject names that are absolute (`/x`, `C:\x`), contain `..` segments, `\`, NUL or control characters, or exceed 255 bytes; the stored key is generated (`<FileId>/<EntryIndex>`).
- Directory entries are skipped; symlink, hardlink, device and FIFO entries (tar types, zip external attributes) are rejected, never materialised.
- Encrypted entries are rejected unless the feature needs them.
- Nested archives are stored as files, never recursively extracted (unless the owner asks, then depth 1 with the same budget shared).
- DOCX and XLSX parsers get the same limits (entry count, uncompressed bytes) before parsing XML; spreadsheet row limits follow `backend/files/import-export.md`.

### Standard — adds

- Extraction runs in a job (`backend/reliability/background-jobs.md`) with a 60 s timeout and a memory cap; the request only accepts the upload.
- Each accepted entry gets a row (`ArchiveEntries(FileId, EntryIndex, TenantId, Name, SizeBytes, StorageKey, Status)`) with `UNIQUE (TenantId, FileId, EntryIndex)`.
- On rejection or crash the job deletes everything it wrote for that archive (prefix `<FileId>/`) and marks the archive `Rejected` or `Failed`; no half-extracted set is visible.
- Each extracted file goes through the same type detection and processing as a direct upload.

### Advanced — adds

- The extractor runs in a worker with no network and no database credentials; it reports results through the job queue.
- Per-tenant storage quota checked against the uncompressed total before writing (`backend/reliability/quotas-soft-limits.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Entry `../../app/.env`, `/etc/cron.d/x`, `C:\Windows\x`, `a/../../b` | `422 ARCHIVE_REJECTED` (`UnsafeEntryName`); nothing written outside, nothing written at all |
| Zip bomb: 42 KB archive whose entries expand to petabytes, headers claiming small sizes | Actual output counted while streaming; aborts at 500 MB total or ratio 100:1 → `422` (`TooLarge`) |
| 200,000 tiny entries | Aborts at entry 1,001 → `422` (`TooManyEntries`) |
| Symlink entry pointing to `/etc/passwd`, then a file written "through" it | Symlink entries rejected; even if missed, entries are written to generated keys, never through a path |
| Two entries named `photo.jpg` | Both stored under different generated keys; the display name is the same |
| Arabic file names encoded in CP437 or broken UTF-8 | Decoded when the UTF-8 flag is set, otherwise shown as a sanitised fallback (`file-12.jpg`); never used as a path |
| XLSX with 1 GB of shared strings | The workbook reader's uncompressed-byte limit aborts → `422` before parsing |
| Cross-tenant: job payload `FileId` of another tenant | The job loads the archive with the payload's `TenantId`; mismatch → not found, job fails without retry |
| Data at 100×: a 2 GB archive with 1,000 photos | Streamed in chunks; each entry uploaded as it finishes and the reader waits once 4 uploads are pending, so memory stays under the chunk size plus 5 entry buffers (at most 250 MB at the 50 MB entry cap) |
| Twice / parallel: the extraction job runs twice for the same archive | A conditional `Pending → Extracting` update that records the job id: a second job matches no row and exits, a retry of the same job id continues; `UNIQUE (TenantId, FileId, EntryIndex)` with `ON CONFLICT DO NOTHING` backs it |
| Job crashes after 300 of 1,000 entries | The retry deletes the `<FileId>/` prefix and its rows, then starts over; the archive shows `Failed` only after the last retry |
| Old rows: archives extracted by an earlier version to `uploads/<OriginalName>/` | A one-time job moves them to generated keys and deletes the name-based folders |

## Example — Standard, Bun + fflate

```ts
import { Unzip, UnzipInflate } from "fflate"

const Limits = { Entries: 1000, EntryBytes: 50 * 1024 * 1024, TotalBytes: 500 * 1024 * 1024, Ratio: 100 }

export function UnsafeName(Name: string) {
  return Name.length === 0 || Buffer.byteLength(Name) > 255 || /[\u0000-\u001f\\]/.test(Name) ||
    Name.startsWith("/") || /^[a-zA-Z]:/.test(Name) || Name.split("/").includes("..")
}

export async function ExtractArchive(TenantId: string, FileId: string, Chunks: AsyncIterable<Uint8Array>) {
  let Count = 0
  let Total = 0
  let Failure: string | null = null
  let WriteError: unknown = null
  const Writes: Promise<unknown>[] = []
  const Reader = new Unzip((Entry) => {
    if (Failure || Entry.name.endsWith("/")) return
    if (++Count > Limits.Entries) return void (Failure = "TooManyEntries")
    if (UnsafeName(Entry.name)) return void (Failure = "UnsafeEntryName")
    const Index = Count
    const Parts: Uint8Array[] = []
    let Size = 0
    Entry.ondata = (Err, Data, Final) => {
      if (Err) return void (Failure = "Corrupt")
      Size += Data.length
      Total += Data.length
      if (Size > Limits.EntryBytes || Total > Limits.TotalBytes || (Entry.size > 0 && Size / Entry.size > Limits.Ratio)) {
        Failure = "TooLarge"
        return Entry.terminate()
      }
      Parts.push(Data)
      if (Final) Writes.push(SaveEntry(TenantId, FileId, Index, Entry.name, Buffer.concat(Parts)).catch((E) => { WriteError ??= E }))
    }
    Entry.start()
  })
  Reader.register(UnzipInflate)
  for await (const Chunk of Chunks) {
    Reader.push(Chunk)
    if (Failure || WriteError) break
    if (Writes.length >= 4) await Promise.all(Writes.splice(0))
  }
  if (!Failure && !WriteError) Reader.push(new Uint8Array(0), true)
  await Promise.all(Writes)
  if (Failure || WriteError) await DeleteArchiveOutputs(TenantId, FileId)
  if (Failure) throw new AppError("ARCHIVE_REJECTED", 422, { Reason: Failure })
  if (WriteError) throw WriteError
}
```

`Entry.size` is the compressed size from the header; the ratio uses it only as a denominator, while sizes that matter are counted from produced bytes. `SaveEntry` uploads to `files/<TenantId>/<FileId>/<Index>` and inserts the `ArchiveEntries` row with `ON CONFLICT DO NOTHING`. `fflate` does not surface symlink attributes, which is safe here because nothing is written by path; use `yauzl` when external attributes must be inspected. The loop waits for pending uploads every 4 entries, so finished entries never pile up in memory while storage is slow. The job maps `ARCHIVE_REJECTED` to the archive's `Rejected` status without retrying; a storage write error is rethrown so the job retries from a clean prefix.

Other stacks: Java `ZipInputStream` with `normalize()` and `startsWith(Base)` checks (the classic zip-slip fix), but counting bytes still matters; Python `zipfile` with `ZipInfo.file_size` is a claim, so count the bytes read.

## Verify

- [ ] `[M]` An archive with `../evil.txt` is rejected and nothing appears anywhere on disk or in storage.
- [ ] `[M]` `42.zip` (or a generated 10 GB-of-zeros archive) is rejected within seconds and memory stays under 200 MB.
- [ ] `[M]` `grep -rnE "unzip |tar -x|extractAllTo|path\.join\([^)]*entry" src/` finds nothing.
- [ ] `[S]` Killing the job halfway and letting it retry leaves exactly the full set of entries, no duplicates.
- [ ] `[A]` The extractor process cannot open a TCP connection to the database host.

## Pitfalls

- **`AdmZip.extractAllTo(Dir)` or `unzip -o`** → zip slip writes outside the folder → stream and write by generated key.
- **Trusting `uncompressedSize` from the header** → bombs lie → count produced bytes.
- **Prefix check with `startsWith(Base)` without a trailing separator** → `/data/up` matches `/data/uploads-other` → better: never write by name.
- **Extracting in the request** → one upload blocks a worker for minutes → job with timeout.

## Related

`security/injection.md` · `backend/files/uploads.md` · `security/file-upload-attacks.md` · `backend/files/import-export.md` · `backend/reliability/background-jobs.md`
