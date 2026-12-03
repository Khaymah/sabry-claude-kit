# Uploading photos and files from the phone

- **Situation:** the app attaches photos or documents: proof-of-delivery photos, ID card scans, receipts, product photos taken by a seller, inspection pictures; "the upload stops when the app goes to the background", 6 MB iPhone HEIC photos on 3G, "the photo uploaded twice", the customer's home location hidden in the photo, the app killed in the middle of uploading.
- **Skip when:** the server side (presigned `PUT`, type sniffing, `Files` row, `complete`): `backend/files/uploads.md`; the web uploader: `frontend/file-upload-ui.md`; showing images: `mobile/image-caching.md`.
- **Decision:** the app picks with the system photo picker or the camera, re-encodes images on the device (longest side 2048 px, JPEG quality 0.8, which drops EXIF and GPS and turns HEIC into JPEG), copies the result into a persisted upload queue in the app's document directory, then runs the three-step flow of `backend/files/uploads.md` (`POST /files` → `PUT` to the presigned URL with progress → `POST /files/:Id/complete`) at most three at a time; a form or record references only file ids that `complete` returned as `Ready`. The server re-checks type, size and ownership on every file; the device's checks are only for speed and data use. Sizes, quality and concurrency are defaults when the project has none; server-side checks and the GPS strip are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few photos per form: picker, device resize, three-step upload, file ids in the record |
| Standard | Field apps: persisted queue surviving restarts, background transfer, retries with fresh URLs, progress per file |
| Advanced | Large videos or PDFs: multipart upload with resumable parts, Wi-Fi-only option, per-tenant storage quotas |

## Rules

### Minimum — always, never cut

- Use the system photo picker (`launchImageLibraryAsync`), which needs no gallery permission on Android 13+ and iOS 14+; request camera permission only when the user taps "take photo" (`mobile/permission-prompts.md`).
- `mediaTypes` and `selectionLimit` match the flow (`["images"]`, 5 photos for proof of delivery); a picked file over the flow's size limit is refused on the device with the limit shown.
- Images are re-encoded on the device before upload (resize to 2048 px max, JPEG 0.8); the original from the gallery is never uploaded, so location EXIF never leaves the phone. The server strips metadata again (`backend/files/uploads.md`).
- The client sends `Purpose`, `SizeBytes` and `ContentType`; it never chooses the storage key, bucket or tenant. The `PUT` uses exactly the `Content-Type` the server signed.
- The record stores file ids only after `complete` answered `Ready`; never a storage URL.
- Picker and camera URIs are temporary: the prepared file is copied into the app's own directory before it is queued.

### Standard — adds

- A persisted queue (`LocalId`, file path, purpose, record link, state, attempts, `FileId`) in the local database; states `Queued` → `Uploading n%` → `Completing` → `Ready` or `Failed` with the reason; the screen shows each file's state and a retry.
- Uploads run with `sessionType: "background"`, so the OS keeps the transfer going when the app is backgrounded; the queue resumes on the next launch for anything left unfinished.
- Retries: network errors and `5xx` back off (1 s, 4 s, 10 s) then `Failed`; a `403` from storage (expired URL) asks for a new slot once, never retries the same URL.
- Three transfers at a time; on cellular, photos only, videos wait for Wi-Fi if the user chose that.
- The local copy is deleted after `Ready`; failed items stay until the user retries or removes them; sign-out deletes the queue directory with the user's data.

### Advanced — adds

- Files over 50 MB use multipart parts of 8 MB with per-part URLs; finished parts are recorded, so a restart resumes at the next part (`frontend/file-upload-ui.md` describes the part flow).
- Storage quota per tenant checked by the server when issuing a slot (`domains/saas/plans-limits.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| iPhone photo in HEIC, 4032 × 3024, 6 MB | Re-encoded on the device to a 2048 px JPEG of a few hundred KB; uploaded as `image/jpeg` |
| Photo taken at the customer's home with GPS in EXIF | Re-encode drops all EXIF; the server strips again; no location stored |
| App killed by the OS at 60% of the second of three photos | The queue survives in the local database; on launch the unfinished item gets a new slot and uploads again; the first photo stays `Ready` |
| Queue waited 15 minutes offline; the presigned URL lived 10 | Storage answers `403`; one new slot is requested and the upload proceeds; the abandoned `Pending` slot is removed by the server's orphan job |
| User picks a 300 MB video in a photo-only flow | Not offered (`mediaTypes: ["images"]`); a document flow with a 20 MB limit refuses it before any request |
| Attacker patches the app to upload an HTML page as `image/jpeg`, or calls `complete` on another user's `FileId` | Server sniffing rejects the bytes; another user's or tenant's file is `404 FILE_NOT_FOUND` |
| The device runs out of space while copying the prepared file | Copy fails; "free up space" message; nothing queued; the gallery original is untouched |
| Old rows: attachments uploaded by older builds at full size | Served through the server's variant job (`quality/performance/image-optimization.md`); never re-uploaded by the app |
| Data at 100×: 2,000 drivers, three proof photos per delivery, end-of-shift burst | Bytes go phone → storage directly; the API only signs and completes (two small requests per file); three transfers per phone keep the uplink from stalling |
| Twice / parallel: "Attach" tapped twice, or the queue runner started by both launch and resume | Each queued item has a `LocalId` and the runner is single-flight; `complete` is a conditional update, so a second call returns `200 { Status: "Ready" }` |

## Example — Standard, Expo SDK 58 (`expo-image-picker`, `expo-image-manipulator`, `expo-file-system`)

```ts
import * as ImagePicker from "expo-image-picker"
import { ImageManipulator, SaveFormat } from "expo-image-manipulator"
import { Directory, File, Paths, UploadType } from "expo-file-system"
import * as Crypto from "expo-crypto"
import { z } from "zod"

const MAX_SIDE = 2048
const SlotSchema = z.object({ FileId: z.uuid(), UploadUrl: z.url() })
const CompleteSchema = z.object({ Status: z.enum(["Ready", "Processing"]) })

export async function PickPhotos(Limit: number) {
  const Res = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], allowsMultipleSelection: true, selectionLimit: Limit, quality: 1, exif: false })
  if (Res.canceled) return []
  const Prepared: File[] = []
  for (const A of Res.assets) Prepared.push(await PrepareImage(A.uri, A.width, A.height))
  return Prepared
}

export async function PrepareImage(Uri: string, Width: number, Height: number) {
  const Context = ImageManipulator.manipulate(Uri)
  if (Math.max(Width, Height) > MAX_SIDE) Context.resize(Width >= Height ? { width: MAX_SIDE } : { height: MAX_SIDE })
  const Rendered = await Context.renderAsync()
  const Saved = await Rendered.saveAsync({ compress: 0.8, format: SaveFormat.JPEG })
  const QueueDir = new Directory(Paths.document, "upload-queue")
  if (!QueueDir.exists) QueueDir.create()
  const Target = new File(QueueDir, `${Crypto.randomUUID()}.jpg`)
  await new File(Saved.uri).move(Target)
  return Target
}

export async function UploadOne(Item: { LocalId: string; Path: string; Purpose: string }, Signal: AbortSignal, OnProgress: (Ratio: number) => void) {
  const Local = new File(Item.Path)
  for (let Attempt = 0; Attempt < 2; Attempt++) {
    const Slot = await ApiFetch("/files", SlotSchema, {
      Method: "POST",
      Body: { Purpose: Item.Purpose, Name: Local.name, SizeBytes: Local.size, ContentType: "image/jpeg" },
      Signal,
    })
    await UploadQueue.SetFileId(Item.LocalId, Slot.FileId)
    const Put = await Local.upload(Slot.UploadUrl, {
      httpMethod: "PUT",
      uploadType: UploadType.BINARY_CONTENT,
      headers: { "Content-Type": "image/jpeg" },
      sessionType: "background",
      signal: Signal,
      onProgress: (P) => OnProgress(P.totalBytes > 0 ? P.bytesSent / P.totalBytes : 0),
    })
    if (Put.status === 403 && Attempt === 0) continue
    if (Put.status < 200 || Put.status >= 300) throw new ApiError(Put.status, "UPLOAD_FAILED")
    const Done = await ApiFetch(`/files/${Slot.FileId}/complete`, CompleteSchema, { Method: "POST", Signal })
    Local.delete()
    return { FileId: Slot.FileId, Status: Done.Status }
  }
  throw new ApiError(403, "UPLOAD_URL_EXPIRED")
}
```

Photos are prepared one at a time: five 12 MP decodes in parallel can run a low-end Android out of memory. `UploadQueue` is the persisted queue in the local database; its single-flight runner calls `UploadOne` for at most three items at once, applies the backoff for network errors and `5xx`, and records `Ready` with the returned `FileId`. The form submits `FileIds`, never paths or URLs. The `PUT` sends the same `Content-Type` that `POST /files` signed, or storage answers `403`. Typechecked with `tsc --strict` against `expo-image-picker` 58.0 (`mediaTypes: ["images"]`, `selectionLimit`), the `expo-image-manipulator` 58 context API (`manipulate` → `resize` → `renderAsync` → `saveAsync`) and the `expo-file-system` 58 `File.upload` options (`httpMethod`, `uploadType`, `sessionType`, `signal`, `onProgress`).

Other stacks: Flutter `image_picker` with `maxWidth`/`imageQuality`, `flutter_image_compress` for HEIC, and `background_downloader` for background uploads; same three-step server flow.

## Verify

- [ ] `[M]` Upload a photo taken with location on: the stored object has no GPS EXIF (`exiftool` on the downloaded file).
- [ ] `[M]` The saved record holds file ids only; `grep` the API payload for `https://` finds no storage URL.
- [ ] `[S]` Kill the app mid-upload and reopen: the file finishes and the record shows it once.
- [ ] `[S]` Queue offline for longer than the URL lifetime, then go online: uploads complete after one new slot each.
- [ ] `[A]` A 500 MB video resumes from the last finished part after a restart.

## Pitfalls

- **Uploading the gallery original** → 6 MB per photo and the customer's GPS in storage → re-encode on the device.
- **Queueing the picker's temporary URI** → files vanish after a restart → copy into the app's directory first.
- **Saving the presigned or public URL in the record** → expired or forged links → file ids.
- **Retrying an expired URL** → endless `403` → request a new slot once.

## Related

`backend/files/uploads.md` · `frontend/file-upload-ui.md` · `security/file-upload-attacks.md` · `mobile/image-caching.md` · `mobile/permission-prompts.md` · `mobile/api-client-mobile.md` · `domains/logistics/proof-of-delivery.md` · `security/personal-data.md`
