# Barcode and QR generation

- **Situation:** print product labels with barcodes, generate EAN-13 codes for our own products, QR codes on tickets, invoices, receipts, delivery notes or asset tags, "the scanner doesn't read our labels", blurry barcodes on the thermal printer, a QR that exposes an order id anyone can change, barcode scanners typing Arabic letters.
- **Skip when:** codes come printed by the manufacturer and we only scan them (lookup rules: `domains/commerce/product-variants-skus.md`, `domains/logistics/warehouse-picking.md`); ticket QR signing and gate check-in: `domains/booking/events-ticketing-seats.md`; the e-receipt QR content follows the authority's spec (`domains/restaurants/receipts.md`).
- **Decision:** a code encodes either a public identifier (a GS1-assigned GTIN, an internal restricted-circulation EAN-13 starting with `20`, or a Code 128 SKU) validated with its check digit before rendering, or an `https` URL carrying a random token for anything that opens data; never a sequential id, personal data or a price that grants something. Codes are rendered on the server as SVG (`qrcode`, `bwip-js`) with their quiet zone, at integer module sizes for the target printer, and cached by content hash. Formats, sizes and caps are defaults when the project has none; the owner's label layout and printer settings win. Validation before rendering, tokens for access and tenant-scoped lookups are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A QR or barcode on a screen or PDF |
| Standard | Printed labels and tickets: GS1 rules, internal EAN-13 numbering, printer-aware sizes, batch label jobs |
| Advanced | High-volume label printing (ZPL to thermal printers), scanner fleets, verification grading of printed codes |

## Rules

### Minimum — always, never cut

- Validate the value for its symbology before rendering: EAN-13 is 12 digits plus a computed check digit (13 given → the check must match); Code 128 values we generate use `[A-Z0-9-./]` up to 48 characters; a QR payload is at most 512 characters (denser codes fail on phone cameras) → otherwise `400 VALIDATION_FAILED` (`Details: [{ Field: "Value", Code: "invalid_format" }]`).
- A QR that opens anything (ticket, order tracking, invoice view, asset page) encodes `https://<our domain>/t/<random token>` from `backend/data/ids-and-numbers.md`; the token resolves through a tenant-scoped lookup. Never a sequential number, a national id, a phone or customer name.
- Render SVG (vector, sharp at any print size); PNG only for channels that need it, at the printer's DPI.
- Keep the quiet zone: QR margin 4 modules, linear codes the library's default margins; never crop or place them against other ink.
- Routes that return a code image load the owning record by `(TenantId, Id)` first and send `Cache-Control: private`.

### Standard — adds

- Products sold through retailers need GTINs assigned by GS1 (Egypt: GS1 Egypt, prefix `622`, by membership); never invent numbers in a GS1 company range we were not given.
- Internal shelf and warehouse codes use restricted-circulation EAN-13: `20` + two-digit year + 8-digit sequence from `NextNumber(Tx, TenantId, "Barcode", Year)` (`backend/data/ids-and-numbers.md`) + check digit; valid only inside the business, unique per tenant (`UNIQUE ("TenantId", "Code")` on `VariantBarcodes`, `domains/inventory/barcode-labels.md`). The prefix must be one the store's scales do not use for weighed items (scales often use `21`–`29`); change it per tenant when they clash.
- Weighed items (price or weight inside a `2x` code) follow the layout configured on the store's scales; confirm the layout with the scale vendor before parsing or printing them.
- Size: EAN-13 nominal 37.29 × 25.93 mm (allowed roughly 80–200%); QR at least 2 cm wide for phones at arm's length; thermal labels (203 or 300 dpi) use a module width that is a whole number of printer dots, never a scaled image.
- Error correction `M` by default; `H` when a logo covers the centre, tested with real phones before printing.
- Human-readable text under linear codes stays left-to-right inside Arabic labels (`dir="ltr"` on that element).
- Batches (10,000 labels) are a background job that writes one PDF (`backend/files/pdf-generation.md`); rendered SVGs are cached by `sha256(Kind + Value + Options)`.

### Advanced — adds

- Thermal printers driven by ZPL/EPL with the printer's own barcode commands instead of images.
- Print quality checked with a verifier (ISO/IEC 15416 grades) for codes that leave the business.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `6221234567890` entered (the correct check digit for `622123456789` is `1`) | `400 VALIDATION_FAILED`; the check digit is never silently corrected |
| Code 128 value `صنف-١٢` | `400 VALIDATION_FAILED`: Code 128 encodes ASCII only; internal codes are generated from the allowed set |
| QR payload of 3,000 characters (a whole invoice as JSON) | `400 VALIDATION_FAILED`; the QR carries a short token URL and the page shows the invoice |
| Delivery note QR printed as `/orders/1047` | Never: anyone could try `/orders/1048`; it encodes `/t/<token>` resolved per tenant |
| Attacker: `GET /tickets/<another tenant's Id>/qr.svg` | Ticket loaded with the tenant filter → `404 TICKET_NOT_FOUND`; no image rendered |
| Scanner in front of a PC with the Arabic keyboard layout sends `٦٢٢١٢٣…` or Arabic letters, plus a trailing Enter | Input trimmed, Arabic-Indic digits mapped to ASCII; Arabic letters in a code field → `422 UNKNOWN_BARCODE` with a hint to set the scanner to send key codes for US layout |
| Barcode PNG scaled to fit a 203 dpi thermal label | Bars blur and scans fail; the label uses an integer dot width per module or the printer's native barcode command |
| Logo pasted over a QR at error correction `M` | Unreadable on some phones; regenerated at `H` with the logo under ~20% of the area and tested |
| The same internal number generated for two items | Impossible from `NextNumber`; an imported duplicate hits `UNIQUE ("TenantId", "Code")` on `VariantBarcodes` → `409 BARCODE_TAKEN` |
| Data at 100×: 50,000 shelf labels for a new branch | One job, chunks of 1,000, cached SVGs, one PDF per chunk in storage; rendering ~1 ms per code; no request renders more than one code |
| Twice / parallel: the same label image requested twice at once | Deterministic output for the same value; the second is served from the cache or rebuilt identically; `ETag` from the content hash |

## Example — Standard, Bun + qrcode + bwip-js

```ts
import QRCode from "qrcode"
import bwipjs from "bwip-js"

export function Ean13CheckDigit(Twelve: string) {
  const Sum = [...Twelve].reduce((Total, D, I) => Total + Number(D) * (I % 2 === 0 ? 1 : 3), 0)
  return String((10 - (Sum % 10)) % 10)
}

const Bad = [{ Field: "Value", Code: "invalid_format" }]

export function ValidCodeValue(Kind: "qr" | "code128" | "ean13", Value: string) {
  if (Kind === "ean13") {
    if (!/^\d{12,13}$/.test(Value)) throw new AppError("VALIDATION_FAILED", 400, Bad)
    const Check = Ean13CheckDigit(Value.slice(0, 12))
    if (Value.length === 13 && Value[12] !== Check) throw new AppError("VALIDATION_FAILED", 400, Bad)
    return Value.slice(0, 12) + Check
  }
  if (Kind === "code128" && !/^[A-Z0-9\-./]{1,48}$/.test(Value)) throw new AppError("VALIDATION_FAILED", 400, Bad)
  if (Kind === "qr" && (Value.length > 512 || !Value.startsWith("https://"))) throw new AppError("VALIDATION_FAILED", 400, Bad)
  return Value
}

export async function RenderCodeSvg(Kind: "qr" | "code128" | "ean13", Raw: string) {
  const Value = ValidCodeValue(Kind, Raw)
  if (Kind === "qr") return QRCode.toString(Value, { type: "svg", errorCorrectionLevel: "M", margin: 4 })
  return bwipjs.toSVG({ bcid: Kind, text: Value, scale: 3, height: 12, includetext: true, textxalign: "center" })
}

export async function NewInternalBarcode(Tx: TTx, TenantId: string, Year: number) {
  const Seq = await NextNumber(Tx, TenantId, "Barcode", Year)
  if (Seq > 99_999_999) throw new AppError("BARCODE_RANGE_EXHAUSTED", 409)
  const Twelve = `20${String(Year % 100).padStart(2, "0")}${String(Seq).padStart(8, "0")}`
  return Twelve + Ean13CheckDigit(Twelve)
}
```

`NewInternalBarcode` runs last in the transaction that creates the variant (as `DocumentCounters` requires) and inserts the code into the barcodes table in the same transaction. The year inside the number keeps the per-year counter from repeating codes across years. `qrcode.toString` returns a promise without a callback; `bwip-js` `toSVG` is synchronous (run with qrcode 1.5.4 and bwip-js 4.11.4: both return SVG strings, and bwip-js itself also rejects a wrong EAN-13 check digit). Ticket QRs that must verify offline add the HMAC described in `domains/booking/events-ticketing-seats.md`.

Other stacks: Python `segno` / `python-barcode`; .NET `ZXing.Net`; browsers can render the same SVG from the validated value with `qrcode` in the client when no server image is needed.

## Verify

- [ ] `[M]` `622123456789` gets check digit `1`, `6221234567890` is rejected, and `4006381333931` passes.
- [ ] `[M]` No QR in the codebase encodes a sequential id or personal data (`grep` the QR payload builders).
- [ ] `[S]` Printed test labels scan on the actual store scanners and two phone models at the planned size.
- [ ] `[S]` Two parallel variant creations get two different internal barcodes.
- [ ] `[A]` A verifier grades printed retail codes C or better.

## Pitfalls

- **Random 13-digit "EAN" numbers** → clashes with real products at retailers and scanners pick the wrong item → GS1 GTINs or the `20` restricted range.
- **Rasterising and scaling barcodes** → blurred bars, failed scans → SVG or integer module sizes.
- **Putting the customer's phone or national id in the QR** → anyone with a phone camera reads it → token URL.

## Related

`domains/commerce/product-variants-skus.md` · `domains/logistics/warehouse-picking.md` · `domains/booking/events-ticketing-seats.md` · `backend/data/ids-and-numbers.md` · `backend/files/pdf-generation.md` · `frontend/print-pages-web.md`
