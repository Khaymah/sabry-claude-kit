# Signature pad

- **Situation:** "sign here" with a finger or mouse: the customer signs a delivery, a rental contract, a quotation acceptance, a consent form at a clinic, a technician's job sheet, an employee acknowledges a policy; "the signature disappears when I rotate the phone", "the page scrolls while I sign", blurry signatures on the PDF, "can we accept an empty or one-dot signature", "is this legally a signature".
- **Skip when:** the client needs a legally qualified electronic signature (certificate-based, through a licensed provider): integrate that provider instead. Delivery proof rules (OTP, photo, who received): `domains/logistics/proof-of-delivery.md`; storing files: `backend/files/uploads.md`; producing the signed PDF: `backend/files/pdf-generation.md`.
- **Decision:** a drawn signature is evidence of acceptance of one exact document version, not a certificate signature: the pad (`signature_pad` on a canvas scaled to `devicePixelRatio`) produces a PNG on a white background plus a point count, uploaded through the normal upload pipeline; the server accepts PNG only, checks size, dimensions and minimum ink, binds it in one insert-only row to the document's version and SHA-256 hash, the signer and the time, and refuses with `409 DOCUMENT_CHANGED` if the document changed after it was shown. A typed-name alternative with a checkbox exists for people who cannot draw. Limits and names are defaults when the project has none; binding to the document hash, server-side validation and immutability are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Internal acknowledgement, delivery or job sheet signature |
| Standard | Customer-facing contracts, quotations, consent forms, signing by link without an account |
| Advanced | Several signers in order, witness signatures, signed PDF with an audit page, retention rules |

## Rules

### Minimum — always, never cut

- The signature is stored as an uploaded PNG file (`FileId`), never a base64 string inside a JSON column or the document row.
- The server accepts `image/png` only by magic bytes, at most 200 KB and 3000 × 1000 px, and re-checks a minimum of ink (the client's point count of at least 15 is a hint, not the check). SVG or `toSVG()` output from the browser is never accepted: it can carry script.
- Each signature row is insert-only: `Signatures(Id, TenantId, DocumentId, DocumentVersion, DocumentHash, SignerUserId or ShareLinkId, SignerName, FileId, SignedAt, Ip, UserAgent)`. A wrong signature is superseded by a new row with a reason, never updated or deleted by the app.
- The signing request carries the `DocumentVersion` the user saw; if the document changed since, the answer is `409 DOCUMENT_CHANGED` with the new version to review. The stored `DocumentHash` is the SHA-256 of the exact rendered file shown.
- Every query and write filters by `TenantId`; another tenant's document id answers `404`. Signing by link uses a server-issued single-purpose token (random, hashed, expiring, one signature) (`frontend/copy-share-links.md`).

### Standard — adds

- The canvas has `touch-action: none` (`touch-none`), a fixed height (about 12 rem), white background, dark pen, and is sized to `offsetWidth × devicePixelRatio` (ratio capped at 3, and lower when the result would pass the server's 3000 px width) with the context scaled; on resize or rotation the strokes are saved with `toData()` and redrawn with `fromData()`, so rotating never erases the signature.
- Controls: Undo (drop the last stroke), Clear, and Submit disabled while empty; the canvas has `role="img"` and an `aria-label`; the area says "Sign inside the box" in the user's language.
- Accessibility alternative: "Type your name instead" shows a text field and an "I agree" checkbox; the server stores `Method: "Typed"` with the typed name and the same document binding (WCAG 2.5.1: no path-based gesture without an alternative).
- Show the full document (or its summary and a link to the full PDF) above the pad, and the signer's name, date and time next to the box before submit.
- Submit sends the PNG through the upload endpoint, then the sign call with `FileId`, `DocumentVersion` and an `Idempotency-Key` created when the pad opened (`backend/reliability/idempotency.md`).
- Dark mode keeps the pad white with a dark pen, so the stored image reads on paper and in PDFs (`frontend/theming-dark-mode.md`).
- Legal status in Egypt: a drawn image is evidence, while equivalence to a handwritten signature under the e-signature law (Law 15 of 2004) is tied to certified signatures from licensed providers; confirm with the owner's lawyer which documents need what, and record the answer with its date.

### Advanced — adds

- Several signers: each signs the same `DocumentHash` in the order the workflow sets (`backend/workflows/approvals.md`); the final PDF is generated after the last signature with an audit page listing signers, times, IPs and the hash.
- Retention and deletion of signature images follow the document's retention, not a shorter media cleanup.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User taps Submit with an empty pad or one dot | Submit disabled on the client; a forged request with a near-empty PNG fails the server ink check → `400 VALIDATION_FAILED` on `Signature` |
| Phone rotated mid-signature | Strokes saved and redrawn at the new size; nothing lost; Undo still works stroke by stroke |
| Page scrolls while drawing on Android | Prevented by `touch-action: none` on the canvas only; the rest of the page scrolls normally |
| Attacker uploads an SVG with `<script>` or HTML renamed `.png` | Magic bytes are not PNG → `400 VALIDATION_FAILED`; nothing stored or served |
| Document edited after the customer opened it, then the customer signs | `409 DOCUMENT_CHANGED`; the new version is shown; the old signature is not attached to the new text |
| Attacker signs with another tenant's `DocumentId` or a used link token | `404` for the foreign id; a used or expired token → `410 LINK_EXPIRED`; no row written |
| Screen-reader or keyboard-only user | "Type your name instead" path with checkbox; stored as `Typed` with the same binding |
| 4K tablet with `devicePixelRatio` 4 and a 1,280 px wide pad | Ratio capped at 3 and then at 3000 ÷ 1280 ≈ 2.3, so the PNG is under 3000 px wide and 200 KB; the server accepts it; lines stay sharp in the PDF |
| Data at 100×: 50,000 delivery signatures a day | One small PNG upload and one indexed insert each; images in object storage, not the database; the PDF job reads them by `FileId` in batches |
| Twice / parallel: Submit double-tapped on a slow network | Same `Idempotency-Key`; one `Signatures` row; the second call returns the stored result |

## Example — Standard, Next.js + signature_pad 5

```tsx
"use client"

export function SignatureField({ Label, OnChange }: { Label: string; OnChange: (Png: Blob | null, Points: number) => void }) {
  const Canvas = useRef<HTMLCanvasElement>(null)
  const Pad = useRef<SignaturePad | null>(null)
  const [Empty, SetEmpty] = useState(true)
  const Latest = useRef(OnChange)
  useEffect(() => { Latest.current = OnChange })
  const Emit = () => {
    const P = Pad.current
    if (!P || P.isEmpty()) { SetEmpty(true); return Latest.current(null, 0) }
    SetEmpty(false)
    const Points = P.toData().reduce((Sum, G) => Sum + G.points.length, 0)
    Canvas.current?.toBlob((B) => Latest.current(B, Points), "image/png")
  }
  useEffect(() => {
    const El = Canvas.current
    if (!El) return
    const P = new SignaturePad(El, { backgroundColor: "rgb(255,255,255)", penColor: "rgb(17,24,39)", minWidth: 0.8, maxWidth: 2.6 })
    Pad.current = P
    const Resize = () => {
      const Data = P.toData()
      const Ratio = Math.min(Math.max(window.devicePixelRatio || 1, 1), 3, 3000 / Math.max(El.offsetWidth, 1))
      El.width = El.offsetWidth * Ratio
      El.height = El.offsetHeight * Ratio
      El.getContext("2d")?.scale(Ratio, Ratio)
      P.clear()
      P.fromData(Data)
    }
    const Observer = new ResizeObserver(Resize)
    Observer.observe(El)
    P.addEventListener("endStroke", Emit)
    return () => { Observer.disconnect(); P.removeEventListener("endStroke", Emit); P.off() }
  }, [])
  const Undo = () => { const Data = Pad.current?.toData() ?? []; Data.pop(); Pad.current?.fromData(Data); Emit() }
  const Clear = () => { Pad.current?.clear(); Emit() }
  return (
    <div>
      <canvas ref={Canvas} role="img" aria-label={Label} className="block h-48 w-full touch-none rounded-md border bg-white" />
      <div className="mt-2 flex gap-2">
        <button type="button" onClick={Undo} disabled={Empty}>{Labels.Undo}</button>
        <button type="button" onClick={Clear} disabled={Empty}>{Labels.Clear}</button>
      </div>
    </div>
  )
}

const PngMagic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
export function ReadPngSize(Bytes: Uint8Array): { Width: number; Height: number } | null {
  if (Bytes.length < 24 || PngMagic.some((B, I) => Bytes[I] !== B)) return null
  if (String.fromCharCode(...Bytes.subarray(12, 16)) !== "IHDR") return null
  const View = new DataView(Bytes.buffer, Bytes.byteOffset, Bytes.byteLength)
  return { Width: View.getUint32(16), Height: View.getUint32(20) }
}
```

`ReadPngSize` runs on the server in the upload validator (with the 200 KB cap) before the file is stored; the ink check decodes the PNG with the project's image library and counts dark pixels (default at least 0.2% of the area). Typechecked against `signature_pad` 5.1 (`toData`, `fromData`, `endStroke`, `off` as in its type definitions) with React 19 and TypeScript 5.9; `ReadPngSize` was run under Bun on a PNG and an SVG string (`null`). The canvas resize follows the library README's high-DPI guidance. Other stacks: React Native uses `react-native-signature-canvas`; the server rules do not change.

## Verify

- [ ] `[M]` Submit an empty pad by calling the API directly: `400`; upload an SVG as the signature: `400`.
- [ ] `[M]` Edit the document after opening it, then sign: `409 DOCUMENT_CHANGED`.
- [ ] `[M]` The `Signatures` table has no UPDATE or DELETE grant for the app role.
- [ ] `[S]` Draw, rotate the phone, rotate back: the signature is intact.
- [ ] `[S]` Keyboard only: the typed-name path signs the document.
- [ ] `[A]` The final PDF's audit page lists every signer and the document hash, which matches the stored hash.

## Pitfalls

- **Signature as a data URL in the row** → bloated rows and backups, no size control → uploaded file id.
- **Signing "the document" instead of a version** → a signature appears under text the signer never saw → version plus hash, `409` on change.
- **Canvas resize without redraw** → rotation erases the signature → `toData` / `fromData`.
- **Accepting client SVG** → stored XSS when rendered → PNG only, checked by bytes.

## Related

`domains/logistics/proof-of-delivery.md` · `backend/files/uploads.md` · `backend/files/pdf-generation.md` · `backend/files/document-versions.md` · `frontend/touch-mobile-web.md` · `frontend/accessibility.md` · `security/file-upload-attacks.md`
