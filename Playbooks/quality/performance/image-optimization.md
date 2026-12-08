# Image optimization

- **Situation:** product grids, galleries, banners, avatars, "the page loads slowly because of images", phone photos of 3–6 MB uploaded by admins, `next/image` configuration, WebP or AVIF, layout shifting while images load, the server's CPU spiking on image resizing.
- **Skip when:** an internal tool with a few icons. Accepting the upload itself (type by content, presigned PUT, EXIF stripping): `backend/files/uploads.md`. Private images: `backend/files/signed-urls-storage.md`.
- **Decision:** images are served at the size they are shown: variants (320, 640, 1280 px, WebP) are generated once by a job after upload and served from the CDN, every image has dimensions and a `sizes` attribute, only the LCP image is eager and high priority; an on-the-fly optimizer, when used, accepts only allow-listed sources and widths. The project's widths, formats and image service win; bounded decoding and allow-listed optimizer sources are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any page that shows uploaded images |
| Standard | Catalogs, public pages, mobile users |
| Advanced | Tens of thousands of images, image CDN or `imgproxy`, AVIF |

## Rules

### Minimum — always, never cut

- Every `<img>` / `<Image>` has `width` and `height` (or a fixed aspect-ratio box), so loading never shifts the layout.
- Lists and grids never load the original upload; a thumbnail is ≤ 400 px wide and ~20–40 KB.
- Below-the-fold images are lazy (`loading="lazy"`, the `next/image` default); the LCP image is `priority` (eager, `fetchpriority="high"`), never lazy.
- `next/image` `remotePatterns` lists only our bucket and CDN hosts; never `hostname: "**"`.
- Decoding is bounded: the header's width × height is checked against 50 MP before any resize, and `sharp(Input, { limitInputPixels: 50_000_000 })` is the backstop; a larger image is rejected, not decoded.
- Raster purposes accept JPEG, PNG and WebP by content, checked at `complete` (`backend/files/uploads.md`, `400 FILE_NOT_ALLOWED`); SVG uploads are not served inline from our origin.

### Standard — adds

- A job after upload builds WebP variants at 320, 640 and 1280 px (`withoutEnlargement`), quality ~75, metadata stripped, stored under `tenants/<TenantId>/images/<FileId>/<Width>.webp`.
- `sizes` matches the layout (`(max-width: 768px) 50vw, 25vw`); without it the browser downloads the widest candidate.
- A custom `next/image` loader maps widths to the pre-built variants, so the Next server does no resizing.
- Variants have immutable URLs and long cache headers (`quality/performance/cdn-static-assets.md`).
- Text on banners is HTML over the image, with Arabic `alt` text, not baked into pixels.

### Advanced — adds

- AVIF variants (quality ~50) next to WebP through `<picture>` when encode time in the job is acceptable (AVIF encodes several times slower).
- A blur placeholder ≤ 1 KB stored with the image row.
- An image service (`imgproxy` with signed URLs, Cloudflare Images) when the variant list must stay open-ended.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Product grid of 48 items using 3 MB originals | ~144 MB page becomes 48 × ~25 KB ≈ 1.2 MB, of which only the ~12 visible thumbnails load first |
| `remotePatterns` with `hostname: "**"` and `/_next/image?url=https://evil.example/huge.png&w=3840` | Not allowed: only our bucket host is accepted; other hosts get `400`; the server never fetches arbitrary URLs |
| Upload of a 20,000 × 20,000 PNG (decompression bomb, ~1.6 GB decoded) | The variant job reads the header, sees 400 MP > 50 MP and sets `VariantsError = 'IMAGE_TOO_LARGE'` without decoding; no variant is built and the admin UI shows the reason |
| SVG with `<script>` uploaded as a product image | Detected type not in the raster allow-list at `complete` → `400 FILE_NOT_ALLOWED` (`backend/files/uploads.md`); logos that must be SVG are sanitised and served with `Content-Disposition: attachment` or from a separate domain |
| Hero image lazy-loaded | LCP grows by 1–2 s; hero gets `priority` and is never lazy |
| Image without dimensions in a list | CLS above 0.1 as rows jump; dimensions or an aspect-ratio box fix it |
| Cross-tenant: tenant B guesses tenant A's image path | Public catalog images are public by design; private images (ID scans, invoices) go through signed URLs after a tenant-scoped `Files` lookup → `404` for others |
| `w=99999` sent to the optimizer | Only configured widths are accepted → `400` |
| Data at 100×: 100,000 products × 3 widths | 300,000 WebP files (~15 + 40 + 120 KB per product ≈ 17 GB) built once by jobs at 1–2 images per worker; zero image CPU on requests; CDN serves them |
| Twice / parallel: the same image re-uploaded or the variant job retried | Variant keys are deterministic per `FileId` and width; a retry overwrites identical files; the `Files` row marks `VariantsReadyAt` once |
| 200 users open a new product before its variants exist | The page shows the placeholder and the 640 px variant once ready; the original is never served as a fallback in lists |

## Example — Standard, Bun + sharp + Next.js

```ts
const WIDTHS = [320, 640, 1280] as const

export async function BuildVariants(TenantId: string, FileId: string, Input: Buffer) {
  const Source = sharp(Input, { limitInputPixels: 50_000_000, failOn: "error" }).rotate()
  const Meta = await Source.metadata().catch((E: Error) => (/pixel limit/i.test(E.message) ? "IMAGE_TOO_LARGE" : "UNSUPPORTED_TYPE"))
  if (typeof Meta === "string") return RejectVariants(TenantId, FileId, Meta)
  if (!Meta.width || !Meta.height || !["jpeg", "png", "webp"].includes(Meta.format ?? "")) return RejectVariants(TenantId, FileId, "UNSUPPORTED_TYPE")
  if (Meta.width * Meta.height > 50_000_000) return RejectVariants(TenantId, FileId, "IMAGE_TOO_LARGE")
  for (const Width of WIDTHS) {
    // eslint-disable-next-line no-await-in-loop -- one decode at a time bounds worker memory
    const Body = await Source.clone().resize({ width: Width, withoutEnlargement: true }).webp({ quality: 75 }).toBuffer()
    // eslint-disable-next-line no-await-in-loop -- three fixed writes per image
    await Storage.Put(`tenants/${TenantId}/images/${FileId}/${Width}.webp`, Body, { ContentType: "image/webp", CacheControl: "public, max-age=31536000, immutable" })
  }
  await db.update(Files).set({ VariantsReadyAt: new Date(), Width: Meta.width, Height: Meta.height })
    .where(and(eq(Files.TenantId, TenantId), eq(Files.Id, FileId)))
}

const RejectVariants = (TenantId: string, FileId: string, Reason: "IMAGE_TOO_LARGE" | "UNSUPPORTED_TYPE") =>
  db.update(Files).set({ VariantsError: Reason }).where(and(eq(Files.TenantId, TenantId), eq(Files.Id, FileId)))
```

```tsx
const VariantLoader = ({ src, width }: { src: string; width: number }) =>
  `${src}/${width <= 320 ? 320 : width <= 640 ? 640 : 1280}.webp`

export function ProductCard({ Product }: { Product: { Name: string; ImageBase: string } }) {
  return (
    <Image loader={VariantLoader} src={Product.ImageBase} alt={Product.Name} width={640} height={640}
      sizes="(max-width: 768px) 50vw, 25vw" className="aspect-square object-cover" />
  )
}
```

`BuildVariants` runs in the `Files.ProcessImage` job that `backend/files/uploads.md` enqueues after `complete`, so its outcome is a column, not an HTTP status. `metadata()` reads only the header, so the explicit pixel check runs before any decode; depending on the sharp version `metadata()` may itself throw the pixel-limit error, which maps to the same reason, and `limitInputPixels` stops a pipeline whose header lied. `.rotate()` applies EXIF orientation; sharp drops metadata (including GPS) from the output by default. The three widths are built one after another: a 50 MP image decodes to ~150–200 MB, so three parallel pipelines would triple the peak; the image queue runs with a concurrency of 1–2 per worker.

Other stacks: Laravel `intervention/image` in a queued job; Astro `<Image>` with `widths`; Cloudflare Images variants instead of the job.

## Verify

- [ ] `[M]` Lighthouse mobile on a product grid: total image bytes recorded before and after; no image larger than 2× its display size flagged.
- [ ] `[M]` `curl "/_next/image?url=https://example.org/x.png&w=640&q=75"` returns 400.
- [ ] `[M]` A 20,000 × 20,000 PNG ends with `VariantsError = 'IMAGE_TOO_LARGE'` and the worker's RSS does not jump.
- [ ] `[S]` Every `<Image>` in lists has `sizes`; CLS on the grid < 0.1 in PageSpeed.
- [ ] `[S]` Variant job for 100 images completes and each `Files` row has `VariantsReadyAt`; average variant size recorded.
- [ ] `[A]` AVIF vs WebP bytes compared on 50 real catalog images before enabling AVIF.

## Pitfalls

- **Serving the original upload with CSS `width: 200px`** → megabytes per card → variants.
- **Open `remotePatterns`** → free image proxy for anyone, CPU and bandwidth abuse → allow-list our hosts.
- **`priority` on every image** → nothing is prioritised → only the LCP image.

## Related

`backend/files/uploads.md` · `backend/files/signed-urls-storage.md` · `quality/performance/cdn-static-assets.md` · `frontend/seo-technical.md` · `backend/reliability/background-jobs.md`
