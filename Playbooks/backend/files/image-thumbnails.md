# Thumbnails and previews

- **Situation:** thumbnails for documents and attachments lists, a preview image for PDFs and videos, square avatars and product crops, "we added a new size and old images don't have it", iPhone HEIC photos, transparent PNG logos turning black, an ID-scan thumbnail reachable by a public link, the original shown in a list because the thumbnail wasn't ready.
- **Skip when:** the image variant widths, `sizes`, CDN and decode limits for catalog images: `quality/performance/image-optimization.md` (this file builds on it). The upload itself: `backend/files/uploads.md`. Malicious files: `security/file-upload-attacks.md`.
- **Decision:** previews are derived files built by a job after upload, one pipeline per detected type (raster via `sharp`, PDF first page via `pdftoppm`, video frame via `ffmpeg`, everything else an icon), stored under the original's tenant prefix with deterministic keys, tracked on the `Files` row (`VariantsVersion`, `VariantsReadyAt`, `VariantsError`), served with exactly the original's permission, and rebuilt by a chunked backfill whenever the variant spec version changes. Sizes and tools are defaults when the project has none; the project's image service wins. Same permission as the original, bounded decoding and sandboxed tool runs are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Image uploads shown in lists: raster thumbnails, placeholder until ready |
| Standard | Documents and attachments: PDF and video previews, crops, spec versioning and backfill |
| Advanced | Hundreds of thousands of files: separate preview workers, per-type queues, cost tracking |

## Rules

### Minimum — always, never cut

- A thumbnail is as private as its original: an ID scan's preview lives under `tenants/<TenantId>/<Purpose>/<FileId>/…` and is served through the signed-URL route after the same check (`backend/files/signed-urls-storage.md`); only public catalog images go to the public CDN path.
- The pipeline is chosen by the type detected from bytes at upload, never by extension.
- Decoding is bounded before work starts (pixel limit 50 MP, `limitInputPixels`, PDF page 1 only, video one frame), and every external tool runs with a timeout and no shell (`execFile` with an argument array).
- Lists never fall back to the original while a preview is missing: they show a placeholder or the type icon.
- Deleting or replacing the original deletes its preview keys; a replacement gets a new `FileId`, so cached URLs of the old preview never show the new content.

### Standard — adds

- Spec in code: `PreviewSpec = { Version: 3, Sizes: [160, 480], Crop: "attention" }`; files store the `VariantsVersion` they were built with.
- Raster: `.rotate()` for EXIF orientation, square crops with `fit: "cover"` and `position: sharp.strategy.attention`, alpha kept in WebP, flattened on white for JPEG output; animated GIF/WebP use the first frame.
- PDF: `pdftoppm -png -f 1 -l 1 -singlefile -scale-to 480`, then through `sharp` like any raster; encrypted or broken PDFs get `VariantsError = 'PREVIEW_UNAVAILABLE'` and the PDF icon.
- Video: `ffmpeg -nostdin -ss 1 -i <file> -frames:v 1` (from second 0 when the video is shorter), then `sharp`; audio and office files get icons.
- HEIC/HEIF: accepted only if the worker has a HEIF decoder installed and tested; otherwise rejected at `complete` with `400 FILE_NOT_ALLOWED` and a message to share as JPEG (prebuilt `sharp` does not decode HEIC).
- Raising `PreviewSpec.Version` starts a backfill: a long job walks `Files` with `"VariantsVersion" < 3` by keyset in chunks (`backend/reliability/long-jobs-progress-resume.md`) at a bounded rate.

### Advanced — adds

- Preview workers run as their own service with `CPUWeight` below the web process and per-type queues (video previews never wait behind 10,000 images).
- Bytes and CPU seconds per tenant are recorded for storage quotas (`backend/reliability/quotas-soft-limits.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker: tenant B requests the preview URL of tenant A's ID scan by guessing the key pattern | Private previews are not on a public path; the route loads the `Files` row with B's tenant → `404 FILE_NOT_FOUND`; no signed URL is issued |
| Transparent PNG logo converted to a JPEG thumbnail | Flattened on white (`.flatten({ background: "#ffffff" })`), never black; WebP output keeps the alpha |
| Portrait phone photo with EXIF orientation 6 | `.rotate()` applies it; the thumbnail is upright and its metadata stripped |
| 300-page PDF, or a PDF that makes `pdftoppm` hang | Only page 1 rendered; after the 30 s timeout the process is killed and `VariantsError = 'PREVIEW_UNAVAILABLE'` |
| Video of 0.4 s | `-ss 1` exits `0` with no frame; the job sees no file, retries from 0 s; still nothing → `PREVIEW_UNAVAILABLE` and the video icon |
| iPhone HEIC upload with no decoder on the worker | Rejected at `complete` with `400 FILE_NOT_ALLOWED`; never stored as a file the list cannot preview |
| Spec changed from widths `[160, 480]` to `[160, 480, 960]` | Backfill job builds the missing width for every file with an older `VariantsVersion`; lists use the largest available until done |
| Original deleted | Its preview keys are deleted by the same cleanup job; the signed-URL route already returns `404` from the row |
| Data at 100×: 1M existing files to backfill | Keyset chunks of 200 by `("VariantsVersion", "Id")` index, 2 workers, ~100 ms per image ≈ 14 hours spread over nights; uploads keep priority in their own queue |
| Twice / parallel: the preview job retried or run twice for one file | Deterministic keys overwrite identical bytes; `VariantsReadyAt` set by a conditional update on `VariantsVersion < Spec`, so the row is stamped once |

## Example — Standard, Bun + sharp

```ts
const PreviewSpec = { Version: 3, Sizes: [160, 480] } as const
const Run = promisify(execFile)

export async function BuildPreview(TenantId: string, FileId: string) {
  const File = await LoadFile(TenantId, FileId)
  if (!File || File.Status !== "Ready" || File.VariantsVersion >= PreviewSpec.Version) return
  const Dir = await mkdtemp(join(tmpdir(), "preview-"))
  try {
    const Source = join(Dir, "source")
    await Storage.Download(File.StorageKey, Source)
    const Raster = await ToRaster(File.MimeType, Source, Dir)
    if (!Raster) return MarkPreview(TenantId, FileId, "PREVIEW_UNAVAILABLE")
    const Base = sharp(Raster, { limitInputPixels: 50_000_000 }).rotate()
    const Bodies = await Promise.all(PreviewSpec.Sizes.map((Size) =>
      Base.clone().resize(Size, Size, { fit: "cover", position: sharp.strategy.attention }).webp({ quality: 75 }).toBuffer())).catch(() => null)
    if (!Bodies) return MarkPreview(TenantId, FileId, "PREVIEW_UNAVAILABLE")
    for (const [I, Size] of PreviewSpec.Sizes.entries()) await Storage.Put(`${File.StorageKey}/preview/${Size}.webp`, Bodies[I], { ContentType: "image/webp" })
    await MarkPreview(TenantId, FileId, null)
  } finally {
    await rm(Dir, { recursive: true, force: true })
  }
}

async function ToRaster(Mime: string, Source: string, Dir: string) {
  if (["image/jpeg", "image/png", "image/webp", "image/gif"].includes(Mime)) return Source
  const Out = join(Dir, "frame")
  try {
    if (Mime === "application/pdf") {
      await Run("pdftoppm", ["-png", "-f", "1", "-l", "1", "-singlefile", "-scale-to", "480", Source, Out], { timeout: 30_000 })
      return `${Out}.png`
    }
    if (Mime.startsWith("video/")) {
      for (const At of ["1", "0"]) {
        await Run("ffmpeg", ["-nostdin", "-v", "error", "-format_whitelist", "mov,matroska", "-ss", At, "-i", Source, "-frames:v", "1", "-y", `${Out}.png`], { timeout: 30_000 })
        if (await Bun.file(`${Out}.png`).exists()) return `${Out}.png`
      }
    }
  } catch {
    return null
  }
  return null
}

const MarkPreview = (TenantId: string, FileId: string, Reason: string | null) =>
  db.update(Files)
    .set({ VariantsVersion: PreviewSpec.Version, VariantsError: Reason, VariantsReadyAt: Reason ? null : sql`now()` })
    .where(and(eq(Files.TenantId, TenantId), eq(Files.Id, FileId), lt(Files.VariantsVersion, PreviewSpec.Version)))
```

`ffmpeg -ss 1` on a 0.4 s video exits `0` and writes no file (checked with ffmpeg 6.1), so the branch checks the file and retries from second 0; `-format_whitelist` refuses an HLS playlist or `concat` list posing as a video. A decode error from `sharp` (corrupt or over 50 MP) marks the preview unavailable instead of retrying forever; storage errors still fail the job and retry. `sharp` reads only the first frame of a GIF unless `animated: true` is passed. Keys sit under the original's private key, so the signed-URL route signs them after the same `Files` check. Install `poppler-utils` and `ffmpeg` from the distribution and keep them patched; both parse hostile files.

Other stacks: Laravel `spatie/pdf-to-image` and `intervention/image` in a queued job; `imgproxy` for raster previews when an image service already exists (signed URLs on).

## Verify

- [ ] `[M]` The preview of a private file is unreachable without a signed URL; another tenant's file id returns `404`.
- [ ] `[M]` A list with 50 files before their previews are ready loads placeholders, not originals.
- [ ] `[S]` A PDF, an MP4, a transparent PNG and a rotated JPEG each produce a correct preview (fixture test).
- [ ] `[S]` Raising `PreviewSpec.Version` and running the backfill updates every file once; rerunning changes nothing.
- [ ] `[A]` 10,000 queued image previews do not delay a video preview beyond its queue's wait budget.

## Pitfalls

- **Public CDN path for every thumbnail** → private documents readable by anyone with the URL → same permission as the original.
- **`exec("pdftoppm " + name)`** → shell injection through file names → `execFile` with arguments and generated temp paths.
- **Overwriting preview keys on replace with long cache headers** → users see the old image for a year → new `FileId` per upload.

## Related

`quality/performance/image-optimization.md` · `backend/files/uploads.md` · `backend/files/signed-urls-storage.md` · `security/file-upload-attacks.md` · `backend/files/video-audio-uploads.md`
