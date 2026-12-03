# Malicious uploaded files

- **Situation:** someone uploads a file meant to hurt us, not just the wrong type: image decompression bombs, a 100,000 × 100,000 PNG, SVG or HTML with scripts, polyglot files, PDFs with JavaScript, Office files with macros, XML entity attacks in DOCX/XLSX/SVG, a filename that breaks headers, re-uploading different content after the server checked it, "serve user files safely".
- **Skip when:** the app takes no uploads. The upload flow, presigned URLs, content-type detection, size limits, EXIF and malware scanning: `backend/files/uploads.md`; archives and zip slip: `security/path-traversal-zip-slip.md`; spreadsheet formulas: `backend/files/import-export.md`.
- **Decision:** every parser that touches an uploaded file runs in a background job with pixel, page and time limits and external entities disabled; the checked bytes are the served bytes (copied to a server-owned key after verification); user files are served from a separate cookieless domain with `nosniff`, a `sandbox` CSP and `attachment` for anything but raster images. The project's existing convention wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any upload: pixel limits, no SVG/HTML inline, safe `Content-Disposition`, `nosniff` |
| Standard | Production: server-owned final key after verification, separate user-content domain, parsers in jobs with limits |
| Advanced | Documents from the public or regulated data: macro and active-content stripping, CDR (re-rendering), sandboxed parser workers |

## Rules

### Minimum — always, never cut

- Images are decoded with `sharp` and `limitInputPixels` (default 40M pixels) plus width and height caps; beyond → `400 FILE_NOT_ALLOWED`. Animated images are decoded first frame only unless animation is a feature.
- Raster output is re-encoded (WebP/JPEG) from the decoded pixels; the original bytes are not what the app shows inline.
- SVG, HTML, XML and XHTML are never served inline from our origin; if SVG must be accepted, sanitise with an SVG profile and serve as attachment, or rasterise.
- `Content-Disposition` is built from a sanitised name: control characters, quotes, `\`, `/` and bidi override characters (`U+202A–202E`, `U+2066–2069`) removed, ASCII fallback plus RFC 5987 `filename*`; never the raw name in a header.
- Every served user file carries `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`, and the stored, detected `Content-Type`; non-image types are `attachment`.
- XML parsers for user files (DOCX, XLSX, SVG, KML) run with DTDs and external entities disabled.
- ImageMagick and Ghostscript are not run on untrusted files; if unavoidable, a restrictive `policy.xml` and a sandboxed worker.

### Standard — adds

- After `complete` verifies the bytes, the object is copied to a server-owned key (`files/<TenantId>/<FileId>`) that no presigned URL can write; the upload key is deleted. A client cannot replace content after the check.
- User files are served from a separate registrable domain (`usercontent-example.net`), never a subdomain that shares cookies with the app.
- Parsing and processing (images, PDF text extraction, DOCX) happen in a job with a timeout (30 s), a memory limit and a concurrency equal to the cores, never in the request.
- PDFs are always `attachment`; a PDF preview in the app is a rendered image of pages produced in the job.
- Office files with macros (`.docm`, `.xlsm`, VBA parts in the zip) are rejected unless the owner wants them.

### Advanced — adds

- Content disarm: documents are rebuilt (PDF re-rendered, images re-encoded) and only the rebuilt version is offered for download.
- Parsers run in a worker without network access or database credentials.

## Edge cases

| Case | Expected behaviour |
|---|---|
| PNG of 2 KB declaring 100,000 × 100,000 pixels | `sharp` refuses above `limitInputPixels` → `400 FILE_NOT_ALLOWED`; no gigabytes allocated |
| JPEG that is also valid HTML/JS (polyglot) | Detected as JPEG, re-encoded from pixels; served with `nosniff` and the sandbox CSP from the user-content domain: nothing executes |
| SVG avatar containing `<script>` or `onload` | Not in the avatar allowlist → `400`; where SVG is allowed, sanitised and served as attachment |
| Attacker re-uploads `evil.html` to the presigned URL after `complete` passed | The verified bytes were already copied to the server-owned key; the upload key is deleted; the swap changes nothing served |
| Filename `invoice\r\nSet-Cookie: x=1.pdf` or `doc‮fdp.exe` (right-to-left override) | Control and bidi characters stripped; header stays one line; display shows `docfdp.exe` |
| DOCX with an XML external entity pointing at `file:///etc/passwd` | Entities disabled → the parser fails or ignores it; job marks the file `Rejected` |
| PDF with embedded JavaScript | Served as attachment from the user-content domain; previews are images; the script never runs in our origin |
| Cross-tenant: `POST /files/:Id/complete` or attach with another tenant's `FileId` | `404`; the lookup filters by tenant and owner |
| Data at 100×: 1,000 image uploads per minute, 20 MB each | Jobs at core-count concurrency, pixel cap bounds memory per job (~160 MB at 40M px RGBA), queue absorbs bursts; request path only issues URLs |
| Twice / parallel: `complete` called twice while the copy runs | Conditional `Pending → Processing` update; the second call matches no row and returns the current status |
| Old rows: files uploaded before the copy step, still on upload keys with live content | A job copies and re-verifies them, then revokes write access to the old prefix |
| Original filename of 5,000 characters | Truncated to 200 characters after sanitising; the stored key never uses it |

## Example — Standard, Bun + sharp

```ts
import sharp from "sharp"

const InlineTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"])

export async function ProcessImage(Input: Buffer) {
  const Image = sharp(Input, { limitInputPixels: 40_000_000, failOn: "error", animated: false })
  const Meta = await Image.metadata().catch(() => null)
  if (!Meta?.width || !Meta.height || Meta.width > 10_000 || Meta.height > 10_000) throw new AppError("FILE_NOT_ALLOWED", 400)
  return Image.rotate().resize({ width: 2048, height: 2048, fit: "inside", withoutEnlargement: true }).webp({ quality: 80 }).toBuffer()
    .catch(() => { throw new AppError("FILE_NOT_ALLOWED", 400) })
}

const Unsafe = /[\u0000-\u001f\u007f"\\/\u202a-\u202e\u2066-\u2069]/g

export function SafeFileName(Name: string) {
  const Clean = Name.normalize("NFC").replace(Unsafe, "").trim().slice(0, 200)
  return Clean || "file"
}

const Rfc5987 = (Value: string) =>
  encodeURIComponent(Value).replace(/['()*]/g, (Ch) => `%${Ch.charCodeAt(0).toString(16).toUpperCase()}`)

export function UserFileHeaders(File: { MimeType: string; OriginalName: string }) {
  const Name = SafeFileName(File.OriginalName)
  const Ascii = Name.replace(/[^\x20-\x7e]/g, "_")
  const Mode = InlineTypes.has(File.MimeType) ? "inline" : "attachment"
  return {
    "Content-Type": File.MimeType,
    "Content-Disposition": `${Mode}; filename="${Ascii}"; filename*=UTF-8''${Rfc5987(Name)}`,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Cache-Control": "private, max-age=300",
  }
}
```

`ProcessImage` runs in the `Files.ProcessImage` job; `sharp` drops EXIF by default and `.rotate()` applies the orientation first. The same headers go on the object as metadata when files are served by presigned URL from storage, so the storage domain sends them too. `Cross-Origin-Resource-Policy: cross-origin` lets the app (another site) embed the images; keep it `same-site` if files are served from the app's own site.

Other stacks: Python Pillow sets `Image.MAX_IMAGE_PIXELS`; `defusedxml` for XML; Java disables DTDs with `XMLConstants.FEATURE_SECURE_PROCESSING` plus `disallow-doctype-decl`.

## Verify

- [ ] `[M]` A 100,000 × 100,000 PNG is rejected without the worker's memory rising above 200 MB.
- [ ] `[M]` An HTML file renamed `.png` and a script-bearing SVG are never rendered as pages from any URL we serve.
- [ ] `[M]` A filename with `\r\n` produces a single-line `Content-Disposition`.
- [ ] `[S]` Re-uploading to a presigned URL after `complete` does not change what the file URL serves.
- [ ] `[S]` Session cookies are not sent to the user-content domain (DevTools).
- [ ] `[A]` A PDF with JavaScript is offered only as a rebuilt copy.

## Pitfalls

- **Decoding images in the request handler without a pixel limit** → one upload takes the server down → job plus `limitInputPixels`.
- **Verifying the upload key and serving the same key** → content swapped after the check → copy to a server-owned key.
- **User files on `files.example.com` with cookies on `.example.com`** → stored XSS reads sessions → a separate registrable domain.
- **`filename="${OriginalName}"`** → header injection and broken downloads → sanitise plus RFC 5987.

## Related

`backend/files/uploads.md` · `backend/files/signed-urls-storage.md` · `security/path-traversal-zip-slip.md` · `security/xss-user-content.md` · `backend/reliability/background-jobs.md`
