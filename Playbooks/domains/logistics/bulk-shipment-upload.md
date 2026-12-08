# Bulk shipment upload

- **Situation:** merchants upload an Excel or CSV of hundreds or thousands of shipments, "رفع شحنات من شيت اكسل", governorate and area written ten ways, phone numbers with spaces or Arabic digits, COD amounts like "١٬٢٥٠", the same sheet uploaded twice, rows that fail, prices for the whole batch, labels and a pickup request for the valid rows.
- **Skip when:** fewer than ~20 shipments (a form); shipments arrive by API or a store integration (`integrations/shopify-sync.md`, `integrations/woocommerce-sync.md`). The generic import machinery (streaming parse, preview, chunked apply, checkpoints, revert, formula injection) is `backend/files/import-export.md` and `backend/files/idempotent-imports.md`; this file adds what shipments need.
- **Decision:** a shipment upload is an import of type `Shipments` on the idempotent-import machinery: every row is normalised on the server (area through `NameKeyV2` aliases, phone through `NormalizePhone`, money through `ToMinor`, weights in grams), priced against the current rate version and shown in a preview with totals; apply creates only rows the merchant confirmed, keyed by unique `(TenantId, MerchantId, MerchantRef)` so a re-upload never creates a second shipment. Column names, limits and the partial-commit default are defaults when the project has none; server-side normalisation, the merchant forced from the session and the natural-key uniqueness stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Merchants upload up to a few hundred rows; validation, preview, create |
| Standard | Thousands of rows, area aliases, batch pricing and credit check, labels and pickup request as jobs |
| Advanced | Saved column mappings per merchant, address suggestions with review, nightly SFTP drops from big merchants |

## Rules

### Minimum — always, never cut

- One template with Arabic and English headers (`MerchantRef`, `ReceiverName`, `Phone`, `Governorate`, `Area`, `AddressLine`, `CodAmount`, `WeightKg`, `Pieces`, `Notes`); unknown columns are ignored and listed, missing required ones fail the file with `400 VALIDATION_FAILED`.
- Limits at the edge: file ≤ 10 MB, ≤ 5,000 rows per file, cell text ≤ 300 chars, `Pieces` 1–50; over the row limit → `400 VALIDATION_FAILED` before parsing the rest.
- `MerchantId` and `TenantId` come from the session; a `MerchantId` column, if present, is ignored.
- Phone: `NormalizePhone` (`domains/egypt/phone-numbers.md`); must be a mobile for delivery SMS; a landline only as a second number. Errors are per row with the column name.
- Area: governorate and area resolved to ids through `PlaceAliases` folded with `NameKeyV2` (`domains/egypt/addresses-governorates.md`, `domains/egypt/arabic-text-search.md`); exactly one match is used, several or none is a row error with up to three suggestions, never a guess and never a default city.
- COD: `ToMinor(Value, "EGP")` (`backend/data/money.md`), 0 to the merchant's COD cap; `"1,250"`, `"١٬٢٥٠"` and `"1250.00"` all become `125000`; anything else is a row error.
- Weight: kilograms with up to 3 decimals converted to integer grams once; blank → the merchant's default weight, flagged in the preview (re-weighing follows `domains/logistics/volumetric-weight-pricing.md`).
- Cells starting with `=`, `+`, `-` or `@` are text; the error report escapes them (`security/csv-formula-injection.md`).

### Standard — adds

- Policy for this type: `ValidRowsOnly`, shown in the preview ("1,982 will be created, 18 have errors"); the merchant confirms, downloads the error file, fixes and re-uploads only those rows. The owner may switch the type to `AllOrNothing`.
- Duplicates: unique `(TenantId, MerchantId, MerchantRef)` on shipments; a ref already created (earlier upload, API) is reported `Duplicate` with the existing tracking number, not an error that blocks the file; a ref repeated inside the file fails both rows.
- Each valid row is priced with `PriceDelivery` of `domains/logistics/zones-pricing.md` against the rate version stored on the import at preview; if the current version differs at confirm → `409 QUOTE_EXPIRED` and a fresh preview.
- Prepaid or credit merchants: the batch's total fees are checked once at confirm against the balance or credit line (`domains/fintech/credit-limits.md`, `409 CREDIT_LIMIT_EXCEEDED`), not per row.
- Apply in chunks of 500 rows per transaction with the import checkpoint; tracking numbers come from `NextNumber(Tx, TenantId, "Shipment", Year)` per row, taken last in the chunk's transaction.
- After apply, label PDFs (`domains/logistics/carrier-labels.md`, `backend/files/pdf-generation.md`) and one pickup request per merchant and pickup address are jobs enqueued in the last chunk's transaction.
- The preview and error file show the normalised values next to the raw ones, so a merchant sees "مدينه نصر → Nasr City (Cairo)".

### Advanced — adds

- Saved column mappings per merchant for sheets exported from their own systems; the mapping is data, validated like the template.
- Ambiguous areas go to a merchant review screen with a map pin instead of the error file.
- Nightly files over SFTP (`integrations/sftp-file-drops.md`) use the same import type and the file hash dedupe.

## Edge cases

| Case | Expected behaviour |
|---|---|
| The same file uploaded twice | `(TenantId, Type, FileHash)` returns the existing import and its result; no new shipments |
| A different file whose refs overlap an earlier upload | Overlapping refs reported `Duplicate` with their tracking numbers; only new refs are created |
| "6 اكتوبر", "السادس من أكتوبر", "6th of October" | All fold to one alias and resolve to the same city id |
| "October" alone (city or street name) or "مدينة نصر" under governorate Giza | Several matches or governorate mismatch → row error with suggestions; never guessed |
| Phone `٠١٠ ١٢٣٤ ٥٦٧٨` and `+20 10 1234 5678` | Both normalise to `+201012345678` |
| COD `"1.250,50"` (European format) or `"ألف"` | Row error `CodAmount: invalid`; not guessed |
| 5,001 rows | `400 VALIDATION_FAILED` with `Details: [{ Field: "File", Code: "too_big", Params: { MaxRows: 5000 } }]` before any row is stored |
| Rates change between preview and confirm | `409 QUOTE_EXPIRED`; a fresh preview with the new totals |
| Merchant A's sheet carries merchant B's id in a column | Column ignored; rows belong to A from the session; a ref that exists only under B is not a duplicate for A |
| Crash after chunk 3 of 10 | Resume from `LastRow`; chunks 1–3 not repeated; the unique ref index stops any double insert anyway |
| Data at 100×: 300 merchants upload 50k rows between 10:00 and 12:00 | Area aliases and the rate version loaded once per import into a `Map`, no query per row; chunked multi-row inserts; one import in progress per merchant (`409 IMPORT_IN_PROGRESS`) |
| Twice / parallel: the merchant double-clicks "confirm" | Guarded `Previewed → Applying` on the import; the second gets `409 IMPORT_IN_PROGRESS`; one set of shipments |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TRawRow = Record<string, string | undefined>
type TArea = { GovernorateId: string; AreaId: string; ZoneId: string }
type TRowResult = { Ok: true; Row: TShipmentRow } | { Ok: false; Errors: { Field: string; Code: string; Suggestions?: string[] }[] }
type TShipmentRow = { MerchantRef: string; ReceiverName: string; Phone: string; AreaId: string; ZoneId: string; AddressLine: string; CodMinor: bigint; Grams: number; Pieces: number }

export function NormaliseShipmentRow(R: TRawRow, Areas: Map<string, TArea[]>, DefaultGrams: number, CodCapMinor: bigint): TRowResult {
  const Errors: { Field: string; Code: string; Suggestions?: string[] }[] = []
  const Text = (K: string, Max: number) => {
    const V = (R[K] ?? "").trim()
    if (!V || V.length > Max) Errors.push({ Field: K, Code: V ? "too_long" : "required" })
    return V
  }
  const MerchantRef = Text("MerchantRef", 64)
  const ReceiverName = Text("ReceiverName", 100)
  const AddressLine = Text("AddressLine", 300)
  let Phone = ""
  try {
    const P = NormalizePhone(R.Phone ?? "")
    if (P.Type === "Mobile") Phone = P.Phone
    else Errors.push({ Field: "Phone", Code: "not_mobile" })
  } catch { Errors.push({ Field: "Phone", Code: "invalid" }) }
  const Matches = Areas.get(`${NameKeyV2(R.Governorate ?? "")}|${NameKeyV2(R.Area ?? "")}`) ?? []
  if (Matches.length !== 1) Errors.push({ Field: "Area", Code: Matches.length ? "ambiguous" : "unknown", Suggestions: Matches.slice(0, 3).map((M) => M.AreaId) })
  let CodMinor = 0n
  try { CodMinor = R.CodAmount?.trim() ? ToMinor(R.CodAmount, "EGP") : 0n } catch { Errors.push({ Field: "CodAmount", Code: "invalid" }) }
  if (CodMinor > CodCapMinor) Errors.push({ Field: "CodAmount", Code: "too_big" })
  const Ascii = (V?: string) => (V ?? "").trim().replace(/[٠-٩]/g, (D) => String(D.charCodeAt(0) - 0x0660)).replace(/٫/g, ".")
  const Kg = Ascii(R.WeightKg)
  const Grams = Kg === "" ? DefaultGrams : /^\d{1,4}(\.\d{1,3})?$/.test(Kg) ? Math.round(Number(Kg) * 1000) : NaN
  if (!(Grams >= 1 && Grams <= 1_000_000)) Errors.push({ Field: "WeightKg", Code: "invalid" })
  const Pieces = Number(Ascii(R.Pieces) || "1")
  if (!Number.isInteger(Pieces) || Pieces < 1 || Pieces > 50) Errors.push({ Field: "Pieces", Code: "invalid" })
  if (Errors.length) return { Ok: false, Errors }
  return { Ok: true, Row: { MerchantRef, ReceiverName, Phone, AreaId: Matches[0].AreaId, ZoneId: Matches[0].ZoneId, AddressLine, CodMinor, Grams, Pieces } }
}
```

`Areas` is built once per import from `PlaceAliases`, keyed by the folded governorate and area, so the row loop never queries. `Math.round(Number(Kg) * 1000)` is safe here because the regex allows at most 3 decimals and 4 integer digits; Arabic digits in weight and pieces are folded first, and a blank `Pieces` cell means 1. The apply step inserts each chunk with `onConflictDoNothing` on `(TenantId, MerchantId, MerchantRef)` and reports the refs that did not insert as `Duplicate`. Typechecked with TypeScript 5.9 against the `NormalizePhone` signature of `domains/egypt/phone-numbers.md`; run with Bun on the phone, COD and weight rows (with `NormalizePhone` stubbed).

Other stacks: the same per-row normaliser with a preloaded alias map; never a lookup query per row.

## Verify

- [ ] `[M]` Uploading the same file twice creates shipments once.
- [ ] `[M]` A `MerchantId` column naming another merchant changes nothing about ownership.
- [ ] `[S]` A 2,000-row file runs a constant number of lookup queries (aliases and rate version), whatever the row count.
- [ ] `[S]` Confirming after a rate change returns `409 QUOTE_EXPIRED`.
- [ ] `[A]` A saved mapping with an unknown target column is rejected when saved, not when used.

## Pitfalls

- **Matching areas with `LIKE '%…%'` per row** → wrong city and thousands of queries → folded aliases in a preloaded map.
- **Creating shipments while parsing** → half a file in the system after a bad row or crash → preview, confirm, chunked apply with checkpoint.
- **Trusting a price or merchant column in the sheet** → merchants set their own fees or ship as someone else → server pricing, session merchant.
- **Refs unique only inside the file** → re-uploads double every pickup → unique index on the merchant's ref.

## Related

`backend/files/idempotent-imports.md` · `backend/files/import-export.md` · `domains/egypt/addresses-governorates.md` · `domains/egypt/phone-numbers.md` · `domains/egypt/arabic-text-search.md` · `domains/logistics/zones-pricing.md` · `domains/logistics/carrier-labels.md` · `security/csv-formula-injection.md`
