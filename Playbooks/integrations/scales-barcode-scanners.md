# Scales, weighed-item labels and barcode scanning

- **Situation:** supermarket or butcher POS with a scale, "الميزان مش بيقرا", label scales (CAS, DIGI, Aclas, Rongta and similar) printing `2x…` barcodes with weight or price inside, reading weight from a serial or USB scale, GS1 DataMatrix or GS1-128 on medicine and food (batch, expiry), one product with several barcodes (piece and carton), scanned code not found, price on the label differs from the POS.
- **Skip when:** every item has a fixed-price manufacturer barcode and nothing is weighed (the scanner rules in `frontend/pos-touch-ui.md` are enough). Generating and printing our own codes: `backend/files/barcode-qr-generation.md`; base units and per-kilo pricing: `backend/data/units-of-measure.md`.
- **Decision:** every scan goes through one server-side parser that recognises, in order, a weighed-item code by the tenant's configured scale template, a GS1 element string (AIs with FNC1 separators), then a plain GTIN or internal code, validates check digits, and resolves the product through a tenant-scoped `ProductBarcodes` table with a quantity factor; weight read live from a scale is taken only from a stable reading through the branch agent or Web Serial, as integer grams. Templates, tolerances and codes are defaults when the project has none; the scale vendor's configured layout and the owner's label-price rule win; check-digit validation and tenant-scoped lookup are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Fixed barcodes plus weighed labels from one scale model: one template, check digits, tenant lookup |
| Standard | Several barcodes per product, GS1 batch and expiry, live scale reading at the POS, PLU sync to label scales |
| Advanced | Many branches and scale models, label-price audits, pharmaceutical serial tracking |

## Rules

### Minimum — always, never cut

- Barcodes are strings, never numbers: leading zeros matter (`0012345678905`), and Excel imports turn them into `1.23E+13` (`backend/files/csv-edge-cases.md`).
- GTINs (EAN-8, UPC-A, EAN-13, GTIN-14) are validated with the mod-10 check digit and stored normalised to 14 digits; a code that fails the check is `400 VALIDATION_FAILED` with `{ Field: "Code", Code: "check_digit" }`, never looked up.
- `ProductBarcodes (TenantId, Code, ProductId, UnitId, Factor)` unique `(TenantId, Code)`: a carton barcode resolves to the product with its unit factor (`backend/data/units-of-measure.md`); every lookup carries the tenant filter, so another tenant's code is "not found".
- Weighed-item codes use GS1 restricted-circulation prefixes (`20`–`29`), whose layout is set on each store's scales, not by a standard: `ScaleTemplates (TenantId, Prefix, ItemDigits, ValueKind, ValueDigits, ValueDecimals, HasPriceCheckDigit)`, confirmed against a printed sample label from that scale.
- Weight is integer grams (or the product's base unit), price integer minor units; `0.75 kg` never travels as a float.
- A weighed item scanned without a matching template is `422 UNKNOWN_BARCODE`; it is never treated as a GTIN of a random product.

### Standard — adds

- Label value kinds: `Weight` → line quantity = weight, price = weight × price per kg rounded once by the stated rule (`backend/data/money.md`); `Price` → the label's price is used and the quantity derived for stock. When a price label disagrees with today's price × weight beyond the tolerance (default 1%), the owner's rule decides (default: honour the label the customer saw, record a `LabelPriceMismatch` for the manager).
- GS1 element strings (GS1-128, GS1 DataMatrix): parse Application Identifiers: `(01)` GTIN, `(10)` batch, `(17)` expiry `YYMMDD`, `(21)` serial, `(310n)` net weight in kg with `n` decimals. Variable-length fields end at the FNC1 separator (ASCII 29, `GS`); scanners must be configured to transmit it (often as a prefix or replacement character), or batch and serial run together. Batch and expiry feed `domains/inventory/batches-expiry.md`; an expired item scanned at the till warns or blocks per tenant rule.
- Live scale reading: scales on RS-232 or USB-serial speak vendor protocols (continuous output or request-response); read through the branch agent (`integrations/escpos-receipt-printers.md`) or Web Serial in Chromium (HTTPS and a user gesture required). Accept only readings flagged stable, wait at most 3 s, reject negative or overload readings, and record tare. Typing a weight by hand is a permission, audited.
- PLU sync to label scales: price and name changes are pushed to scales through the vendor's software or file format before the store opens; the sync job records which scale received which version, and a scale not updated by opening time alerts.
- Camera scanning on phones (`BarcodeDetector` where supported, otherwise a library such as ZXing) feeds the same parser.

### Advanced — adds

- Track-and-trace serials for medicines read from GS1 DataMatrix and stored per sold unit; the authority's reporting rules come from the client's regulatory adviser, never from this file.
- Monthly audit of label-price mismatches per branch and scale.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `2100123012503` on a store whose template is prefix `21`, 5-digit PLU, 5-digit weight in grams | Check digit `3` valid; PLU `00123`, weight 1,250 g; price per kg × 1.25 rounded once |
| Same store, label from a scale configured with price instead of weight | Template for that prefix says `Price`; quantity derived from price ÷ price per kg; a prefix with two possible layouts is a configuration error refused at save |
| EAN-13 with a wrong check digit (misread) | `400 VALIDATION_FAILED` (`check_digit`); POS beeps, nothing added |
| GS1 DataMatrix scanned without the `GS` separator | Batch `(10)` swallows the following `(17)`; the parser rejects the string as ambiguous (`422 GS1_AMBIGUOUS`) instead of storing a wrong batch |
| Expiry `(17)261300` (month 13) or `(17)260231` | Invalid date → `422 GS1_INVALID_DATE`; `00` as day means end of month per GS1 rules |
| Carton barcode of 24 pieces scanned once | One line, quantity 24 base units, carton unit and factor stored on the line |
| Scale reading jumps while the customer leans on the tray | No stable flag within 3 s → "weight not stable", no line |
| Barcode exists only in another tenant's catalogue | Not found for this tenant (`404 BARCODE_NOT_FOUND`); no cross-tenant hint |
| 200-character string or control characters from a misconfigured scanner | `400 VALIDATION_FAILED` above 100 characters; control characters other than `GS` stripped before parsing |
| Data at 100×: 80,000 SKUs, 150,000 barcodes, 30 tills scanning 2 items/s each | Lookup by unique `(TenantId, Code)` plus the POS's local catalogue cache; parse is pure CPU, under 1 ms |
| Twice / parallel: scanner double-reads the same label within 100 ms | The scanner's same-code delay is set at install; the POS still treats each Enter-terminated scan as one unit, and the cashier corrects quantity on screen |

## Example — Standard, TypeScript

```ts
export function GtinValid(Code: string) {
  if (!/^\d{8}$|^\d{12,14}$/.test(Code)) return false
  const Digits = Code.padStart(14, "0").split("").map(Number)
  const Sum = Digits.slice(0, 13).reduce((S, D, I) => S + D * (I % 2 === 0 ? 3 : 1), 0)
  return (10 - (Sum % 10)) % 10 === Digits[13]
}

export function ParseScan(Raw: string, Templates: TScaleTemplate[]): TScan {
  const Code = Raw.replace(/[\x00-\x1c\x1e-\x1f\x7f]/g, "").trim()
  if (Code.length === 0 || Code.length > 100) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Code", Code: "too_big" }])
  if (/^2\d{12}$/.test(Code)) {
    const T = Templates.find((X) => Code.startsWith(X.Prefix))
    if (!T) throw new AppError("UNKNOWN_BARCODE", 422)
    if (!GtinValid(Code)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Code", Code: "check_digit" }])
    const ItemStart = T.Prefix.length
    const Plu = Code.slice(ItemStart, ItemStart + T.ItemDigits)
    const ValueStart = 12 - T.ValueDigits
    const Value = BigInt(Code.slice(ValueStart, 12))
    return { Kind: "Weighed", Plu, ValueKind: T.ValueKind, Value }
  }
  if (Code.includes("\x1d") || /^\(?01\)?\d{14}/.test(Code)) return { Kind: "Gs1", Elements: ParseGs1(Code) }
  if (!GtinValid(Code)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Code", Code: "check_digit" }])
  return { Kind: "Gtin", Gtin: Code.padStart(14, "0") }
}
```

`ValueStart = 12 - ValueDigits` puts the value just before the check digit, the common layout; a template with a price check digit shifts it by one (`HasPriceCheckDigit`). `Value` is grams or minor units per `ValueKind`, scaled by `ValueDecimals` when the scale prints kilograms with decimals. `ParseGs1` splits on `GS`, reads AIs from a table of fixed and variable lengths, validates `(01)` with `GtinValid` and dates with day `00` allowed. Internal non-GS1 codes (Code 128 SKUs) are looked up as is after the GTIN check fails for non-digit input.

Other stacks: the same template table; `bwip-js` and ZXing exist in most languages for generation and camera decoding.

## Verify

- [ ] `[M]` `0012345678905` stays a 13-character string through import, storage and lookup.
- [ ] `[M]` A weighed label from the store's own scale parses to the printed weight and price.
- [ ] `[S]` A GS1 DataMatrix with batch and expiry fills both on the stock line; the same scan without `GS` is rejected.
- [ ] `[S]` An unstable scale reading never creates a line.
- [ ] `[A]` A label printed before a price change is reported as a mismatch the next day.

## Pitfalls

- **Hard-coding `2 PPPPP WWWWW C`** → another store's scales print price, so customers are charged a weight as money → per-tenant templates from a sample label.
- **Barcodes as numbers** → leading zeros lost, lookups fail → strings.
- **Ignoring FNC1** → batch and expiry merged into one field → configure the scanner, reject ambiguous strings.
- **Weight typed by the cashier as normal** → under-weighing fraud → scale reading, manual entry by permission.

## Related

`frontend/pos-touch-ui.md` · `backend/files/barcode-qr-generation.md` · `backend/data/units-of-measure.md` · `domains/inventory/batches-expiry.md` · `backend/data/money.md` · `integrations/escpos-receipt-printers.md`
