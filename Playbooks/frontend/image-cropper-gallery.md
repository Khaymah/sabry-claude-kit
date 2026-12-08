# Image cropper and gallery

- **Situation:** "crop your profile picture", square product photos, a product or property gallery with a main image, reordering photos, alt text, a lightbox with next and previous, "the photo uploads sideways", "the page crashes on iPhone when I crop a big photo", "two main images", catalogue grids loading slowly.
- **Skip when:** images are shown as uploaded with no crop, order or main image (then `frontend/file-upload-ui.md` and `frontend/file-previewers.md` are enough). Variants, formats and `next/image` sizing: `quality/performance/image-optimization.md`.
- **Decision:** avatars and logos are cropped in the browser from a downscaled working copy (longest side 2048 px) and uploaded as the final JPEG at the target size; gallery images upload the original and store a crop rectangle in original pixels that the server validates and renders into variants in a job, so a crop can be changed later without re-uploading. A gallery is an ordered list with exactly one main image, alt text per locale and a size cap, reordered with drag plus move buttons through relative moves; the lightbox is a keyboard-operable dialog. The project's cropper, sizes and caps win over the defaults below; server re-encoding, metadata stripping and tenant checks stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Avatar crop, single product image, alt text |
| Standard | Galleries with order, main image, crop rectangles, lightbox, alt text in Arabic and English |
| Advanced | Focal points for responsive crops, bulk photo sessions (hundreds per day), per-channel aspect ratios |

## Rules

### Minimum — always, never cut

- Never draw a phone photo onto a full-size canvas: decode it in an `<img>` (which applies the EXIF orientation), then draw it scaled onto a canvas of at most 2048 px on the longest side and work from that copy. iOS Safari refuses canvases above about 16.7 million pixels and tabs crash on memory.
- Export with `canvas.toBlob(…, "image/jpeg", 0.9)` (Safari silently returns PNG for unsupported types such as WebP) and upload through the normal flow (`frontend/file-upload-ui.md`); revoke every object URL when the cropper closes.
- The server sniffs, re-encodes and strips metadata (EXIF GPS included) from every image, cropped in the browser or not (`backend/files/uploads.md`).
- Every image has `alt`: a product image defaults to the product name and position and stays editable; decorative images use `alt=""`.
- The cropper has non-drag controls: a labelled zoom slider (`<input type="range">`) and buttons to move and rotate, so keyboard and switch users can crop (WCAG 2.5.7).

### Standard — adds

- Gallery images keep the original; the crop is `{ X, Y, Width, Height }` in original pixels; the server checks `0 ≤ X`, `X + Width ≤ ImageWidth` (same for Y), a minimum of 200 px and the allowed aspect ratio, then renders variants in a job.
- Order uses the relative move of `backend/data/manual-ordering-positions.md` (the image id plus `AfterId | null`, under the product row lock); drag and drop plus "move earlier / later" buttons (`frontend/drag-and-drop.md`).
- Exactly one main image per product: a partial unique index on `(TenantId, ProductId) WHERE IsMain AND NOT IsDeleted`; "set as main" clears the old one in the same transaction; deleting the main image promotes the first remaining one.
- A cap per gallery (default 10 images); the add button disables at the cap and the server answers `409 GALLERY_FULL` beyond it.
- Alt text per locale (`AltAr`, `AltEn`), length-capped at 200, rendered as text.
- Lightbox is a dialog (`frontend/modals-dialogs.md`): arrows and swipe follow the visual direction (in RTL, Left goes to the next image), Escape closes and returns focus to the thumbnail, the counter reads "3 of 8".
- Grids show 320 px variants with `sizes`; the lightbox loads the 1280 px variant on open and preloads only the next one.

### Advanced — adds

- Focal point per image (`FocusX`, `FocusY` as 0–1) so one image serves square, wide and tall slots without separate crops.
- Bulk sessions: queue of hundreds of uploads with a per-file crop step skipped by default (center crop), edited later.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 48-megapixel photo cropped on an iPhone | Working copy at 2048 px; the cropper and canvas stay small; no crash; the result uploads in seconds |
| Photo taken in portrait with an EXIF rotation tag | Shown and cropped upright (the `<img>` decode applies the orientation and the working copy is drawn from it); the server strips EXIF from the stored file |
| HEIC from an iPhone on Chrome desktop (cannot decode) | Avatar: message to choose a JPEG or PNG, or upload the original for a server-side crop; gallery: original uploads, the server converts and applies the stored rectangle |
| Crafted crop `{ X: -50, Width: 100000 }` sent to the API | `400 VALIDATION_FAILED` with `Details` on `Crop`; no render job queued |
| Attacker sets another tenant's image as main, or moves it | Loaded with `TenantId` and `ProductId` → `404 IMAGE_NOT_FOUND`; nothing changes |
| Upload of the 11th image, or two uploads racing for the 10th slot | Button disabled with the reason; the server counts under the product row lock, so a direct or parallel call past 10 gets `409 GALLERY_FULL` |
| Main image deleted | The first remaining image becomes main in the same transaction; the grid updates from the response |
| User cancels the crop dialog | No upload; object URLs and bitmaps released (`Bitmap.close()`, `URL.revokeObjectURL`) |
| Data at 100×: catalogue grid with 2,000 products | Server-side pages of 48, 320 px WebP variants from the CDN with `sizes`, `loading="lazy"` below the fold; the lightbox fetches large variants only on open |
| Twice / parallel: two admins click "set as main" on different images at once | The product row is locked during the change; the partial unique index guarantees one main; the later commit wins and both screens refetch |

## Example — Standard, React + react-easy-crop

```tsx
"use client"

import Cropper, { type Area } from "react-easy-crop"

export async function PrepareWorkingImage(File: File, MaxSide = 2048) {
  const Probe = new Image()
  const ProbeUrl = URL.createObjectURL(File)
  try {
    Probe.src = ProbeUrl
    await Probe.decode()
    const Scale = Math.min(1, MaxSide / Math.max(Probe.naturalWidth, Probe.naturalHeight))
    const Canvas = document.createElement("canvas")
    Canvas.width = Math.round(Probe.naturalWidth * Scale)
    Canvas.height = Math.round(Probe.naturalHeight * Scale)
    const Context = Canvas.getContext("2d")!
    Context.imageSmoothingQuality = "high"
    Context.drawImage(Probe, 0, 0, Canvas.width, Canvas.height)
    return await ToJpeg(Canvas)
  } finally {
    URL.revokeObjectURL(ProbeUrl)
  }
}

export async function CropToJpeg(Working: Blob, Pixels: Area, Size: number) {
  const Bitmap = await createImageBitmap(Working)
  const Canvas = document.createElement("canvas")
  Canvas.width = Size
  Canvas.height = Size
  Canvas.getContext("2d")!.drawImage(Bitmap, Pixels.x, Pixels.y, Pixels.width, Pixels.height, 0, 0, Size, Size)
  Bitmap.close()
  return ToJpeg(Canvas)
}

const ToJpeg = (Canvas: HTMLCanvasElement) =>
  new Promise<Blob>((Resolve, Reject) => Canvas.toBlob((Blob) => (Blob ? Resolve(Blob) : Reject(new Error("ENCODE_FAILED"))), "image/jpeg", 0.9))

export function AvatarCropper({ WorkingUrl, OnCropped }: { WorkingUrl: string; OnCropped: (Pixels: Area) => void }) {
  const [Crop, SetCrop] = useState({ x: 0, y: 0 })
  const [Zoom, SetZoom] = useState(1)
  return (
    <div>
      <div className="relative h-72 w-full">
        <Cropper image={WorkingUrl} crop={Crop} zoom={Zoom} aspect={1} cropShape="round" onCropChange={SetCrop} onZoomChange={SetZoom} onCropComplete={(_, Pixels) => OnCropped(Pixels)} />
      </div>
      <label htmlFor="AvatarZoom">{Labels.Zoom}</label>
      <input id="AvatarZoom" type="range" min={1} max={3} step={0.1} value={Zoom} onChange={(E) => SetZoom(Number(E.target.value))} />
    </div>
  )
}
```

`WorkingUrl` is `URL.createObjectURL` of the `PrepareWorkingImage` result, so the cropper's pixel area matches the blob `CropToJpeg` reads; revoke it on close. Avatars use `Size` 512. `Probe.decode()` rejects for formats the browser cannot decode (HEIC on Chrome), which triggers the fallback message. Other stacks: `react-image-crop` gives the same rectangle; Vue uses `vue-advanced-cropper`.

## Verify

- [ ] `[M]` Crop a 40+ MP photo on an iPhone: no crash, the upload is under 200 KB for a 512 px avatar.
- [ ] `[M]` Download the stored avatar: no EXIF GPS (`exiftool`).
- [ ] `[M]` Crop with the keyboard only (zoom slider and buttons).
- [ ] `[S]` Post a crop outside the image bounds: `400`; post an 11th image: `409 GALLERY_FULL`.
- [ ] `[S]` Run two "set as main" requests concurrently: one main image in the database.
- [ ] `[S]` In Arabic, the lightbox's Left arrow goes to the next image.
- [ ] `[A]` Square and wide slots show the subject via the focal point.

## Pitfalls

- **Full-size canvas from a phone photo** → iOS tab crash → downscaled working copy.
- **`toBlob("image/webp")` everywhere** → Safari uploads large PNGs → JPEG, the server makes WebP variants.
- **Main image as a boolean without a unique index** → two main images after a race → partial unique index.
- **Gallery crop baked into the only stored file** → re-cropping needs a new upload → original plus rectangle.

## Related

`frontend/file-upload-ui.md` · `frontend/file-previewers.md` · `frontend/drag-and-drop.md` · `quality/performance/image-optimization.md` · `backend/files/uploads.md` · `backend/data/manual-ordering-positions.md` · `frontend/modals-dialogs.md`
