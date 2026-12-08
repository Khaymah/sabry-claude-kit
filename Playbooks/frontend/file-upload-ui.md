# File upload UI

- **Situation:** the browser side of uploads: drag and drop, progress bar, cancel, retry, resume a big file after the connection drops, many files at once, image preview, "the upload stops at 90%", "uploading from a phone on 4G", ID scans and invoices attached to a record.
- **Skip when:** the file is under about 1 MB and attached to a form that already posts it once (still validate on the server), or a hosted widget (Uploadcare, Cloudinary) does the whole flow.
- **Decision:** the browser uploads straight to object storage with the presigned URLs the API issues (`backend/files/uploads.md`), using `XMLHttpRequest` for progress and cancel, single `PUT` up to 50 MB and multipart parts of 8 MB above that, three transfers at a time; the record links the file only after the server's `complete` call says `Ready`. The project's upload component, size limits and file-size thresholds win over the defaults below; server-side type, size and permission checks stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Single small files, progress and a clear error |
| Standard | Several files, cancel and retry, previews, files up to a few hundred MB |
| Advanced | Multi-GB files, resume after reload, background upload queue |

## Rules

### Minimum — always, never cut

- Client checks (type allow-list, max size, max count) are for fast feedback only; the server checks the bytes again and decides (`backend/files/uploads.md`). The client never chooses the storage key, bucket or tenant.
- Presigned URLs are requested per file after the user picks it, live minutes, and never go into logs, analytics or the page URL.
- Show per-file state: `Queued`, `Uploading n%`, `Processing`, `Ready`, `Failed (reason)`, `Cancelled`. Never a single spinner for ten files.
- The parent form cannot submit while a file it references is not `Ready`; it submits file ids, never file URLs.
- Previews use `URL.createObjectURL` and `URL.revokeObjectURL` on remove or unmount. Never render a user's SVG or HTML inline; PDFs preview in a sandboxed `<iframe sandbox>` or as a server thumbnail.
- `beforeunload` warns while any upload is in progress.

### Standard — adds

- Progress through `XMLHttpRequest.upload.onprogress` (fetch has no upload progress); cancel through `xhr.abort()` plus a call that marks the server row `Cancelled` (and aborts a multipart upload).
- Concurrency limit of 3 transfers; the rest wait in `Queued`. Each failed transfer retries 3 times with backoff (1 s, 4 s, 10 s) before `Failed`; a `403` from storage (expired URL) asks the API for a fresh URL instead of retrying the old one.
- Files above 50 MB use multipart: the API creates the upload and signs parts in batches; parts of 8 MB; the client sends `ETag`s to `complete`. A failed part retries alone.
- Accept drag and drop, the file picker and paste; the drop zone is a real `<button>`-triggered `<input type="file">` with a label for keyboard and screen readers; progress uses `role="progressbar"` with `aria-valuenow`.
- Images from phones: accept `image/heic` where the server converts it, or convert or reject with a clear message; never fail silently.
- Arabic file names are displayed as given and escaped as text; the stored name is the server's.

### Advanced — adds

- Resume after reload: store `{ UploadId, FileId, Fingerprint }` in IndexedDB keyed by `name + size + lastModified` and the user id; on reselecting the same file, ask the API which parts exist (`ListParts`) and send only the missing ones.
- Optional client-side image resize (max 2560 px, WebP) before upload to save mobile data, with the server still validating.
- Uploads continue across in-app navigation through a queue in a provider above the routes.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker renames `evil.html` to `scan.pdf` and uploads | Client accepts by extension; the server's `complete` detects HTML from the bytes, returns `400 FILE_NOT_ALLOWED` and deletes the stored object; the row never becomes `Ready`; UI shows "file type not allowed" |
| Attacker reuses a presigned URL from another tenant's upload | The URL is bound to a key the server generated for that tenant; `complete` with a `FileId` of another tenant or user returns `404 FILE_NOT_FOUND`; nothing is read or deleted |
| User drops 40 files at once | 3 upload at a time, 37 `Queued`; count above the limit (default 20) is refused before any upload starts with the limit in the message |
| 120 MB video at 2 Mbps on mobile, connection drops at 70% | Multipart: the failed part retries; completed parts are not resent; the bar continues from 70% |
| Tab reloaded during a 2 GB upload | Advanced: reselecting the file resumes from the uploaded parts; Standard: the server row stays `Pending` and the cleanup job removes it |
| Presigned URL expires during a long queue | First `403` from storage triggers one fresh URL request and a retry; never an endless loop |
| User cancels at 40% | Transfer aborted, server row `Cancelled`, multipart aborted so storage holds no orphan parts; the form no longer references it |
| File of 0 bytes, or above the purpose's limit (5 MB for avatars) | Refused in the browser with the limit shown; the server also rejects with `400 FILE_NOT_ALLOWED` if the client check is bypassed |
| Data at 100×: 500 photos in one batch upload page | Concurrency 3, thumbnails generated lazily with `createImageBitmap` for visible rows only, the list virtualised; memory stays under a few hundred MB |
| Twice / parallel: user drops the same file twice | Second one is flagged "already added" by fingerprint (`name + size + lastModified`) and never gets its own `FileId`; a retried `complete` for one `FileId` changes nothing on the server (conditional update from `Pending` only) |
| `complete` succeeds but the record save fails | File stays `Ready` but unlinked; the form keeps the file id and retries the save; the orphan job removes it if never linked |

## Example — Standard, React + TanStack Query

```tsx
export async function UploadOne(File: File, Purpose: string, OnProgress: (Percent: number) => void, Signal: AbortSignal) {
  const Slot = await PostJson<{ FileId: string; UploadUrl: string }>("/api/files", {
    Purpose, Name: File.name.slice(0, 200), SizeBytes: File.size, ContentType: File.type,
  }, Signal)
  await PutWithProgress(Slot.UploadUrl, { "Content-Type": File.type }, File, OnProgress, Signal)
  const Result = await PostJson<{ Status: "Ready" | "Processing" }>(`/api/files/${Slot.FileId}/complete`, {}, Signal)
  return { FileId: Slot.FileId, Status: Result.Status }
}

export function PutWithProgress(Url: string, Headers: Record<string, string>, Body: Blob, OnProgress: (Percent: number) => void, Signal: AbortSignal) {
  return new Promise<void>((Resolve, Reject) => {
    if (Signal.aborted) return Reject(new DOMException("Aborted", "AbortError"))
    const Xhr = new XMLHttpRequest()
    Xhr.open("PUT", Url)
    Object.entries(Headers).forEach(([K, V]) => Xhr.setRequestHeader(K, V))
    Xhr.upload.onprogress = (E) => E.lengthComputable && OnProgress(Math.round((E.loaded / E.total) * 100))
    Xhr.onload = () => (Xhr.status >= 200 && Xhr.status < 300 ? Resolve() : Reject(new UploadError(Xhr.status)))
    Xhr.onerror = () => Reject(new UploadError(0))
    Xhr.onabort = () => Reject(new DOMException("Aborted", "AbortError"))
    Signal.addEventListener("abort", () => Xhr.abort(), { once: true })
    Xhr.send(Body)
  })
}

export async function RunLimited<T>(Tasks: Array<() => Promise<T>>, Limit = 3) {
  const Results: PromiseSettledResult<T>[] = new Array(Tasks.length)
  let Next = 0
  const Worker = async () => {
    while (Next < Tasks.length) {
      const Index = Next++
      Results[Index] = await Tasks[Index]().then(
        (value) => ({ status: "fulfilled", value }) as const,
        (reason) => ({ status: "rejected", reason }) as const,
      )
    }
  }
  await Promise.all(Array.from({ length: Math.min(Limit, Tasks.length) }, Worker))
  return Results
}
```

The `Content-Type` sent on the `PUT` must equal the one signed by `POST /files` (`backend/files/uploads.md`), or storage answers `403`. Each task wraps `UploadOne` with the retry backoff and the fresh-URL-on-403 rule and writes its state (`Uploading n%`, `Ready`, `Failed`, `Cancelled` on `AbortError`) into the queue's state; one `AbortController` per file powers Cancel. Other stacks: Uppy with the AWS S3 plugin implements the same queue, multipart and resume; keep the server `complete` step.

## Verify

- [ ] `[M]` Upload an HTML file renamed `.pdf`: rejected after `complete`, never linked to the record.
- [ ] `[M]` Network tab and logs: presigned URLs do not appear in analytics calls or the page URL.
- [ ] `[S]` Throttle to "Slow 4G", upload 10 files: three run at a time, each has its own bar, cancel works mid-way.
- [ ] `[S]` Cut the network during a 200 MB upload, restore it: only the failed parts are resent.
- [ ] `[A]` Reload during a 1 GB upload, pick the same file: it resumes from the stored parts.

## Pitfalls

- **`fetch` for big uploads** → no progress events, users think it froze → `XMLHttpRequest`.
- **Unlimited parallel uploads** → browser and connection choke, all fail → queue with a limit.
- **Saving the storage URL in the record** → expired or forged links → save the file id.
- **Object URLs never revoked** → memory grows with each preview → revoke on remove.
- **Retrying a 403 with the same URL** → loops forever → request a fresh URL.

## Related

`backend/files/uploads.md` · `backend/files/signed-urls-storage.md` · `frontend/forms.md` · `frontend/accessibility.md` · `frontend/four-states.md`
