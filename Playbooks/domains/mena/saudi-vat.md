# Saudi VAT

- **Situation:** selling in Saudi Arabia: 15% VAT, "ضريبة القيمة المضافة السعودية", tax invoice vs simplified tax invoice (B2C), VAT-inclusive shelf prices, the seller's 15-digit VAT number starting and ending with 3, zero-rated exports, exempt supplies, invoices in a foreign currency, credit and debit notes, an Egyptian product expanding to KSA.
- **Skip when:** the seller is not VAT-registered in Saudi Arabia (store zero tax and the reason). Electronic submission to ZATCA (Fatoora, clearance, reporting, QR, signing) is `domains/mena/saudi-zatca-e-invoicing.md`; Egyptian VAT is `domains/billing/vat-egypt.md`.
- **Decision:** Saudi VAT uses the same engine as Egyptian VAT: integer halalas, a per-line rate in basis points read from the dated `TaxRates` rows (country-coded, confirmed by the owner's accountant), one rounding step per line, stored on an immutable invoice and corrected only by credit or debit notes; each line also carries the ZATCA tax category (`S`, `Z`, `E`, `O`) and an exemption reason code when not `S`, and the invoice type (standard tax invoice for VAT-registered buyers, simplified for consumers) is decided at issue and drives the e-invoicing path. Rates, thresholds and deadlines are dated rows, never constants; the accountant's rules win over every default here. This is engineering guidance, not tax advice.

## Levels

| Level | Pick when |
|---|---|
| Minimum | B2C sales in Saudi Arabia with one rate |
| Standard | B2B and B2C, inclusive and exclusive prices, zero-rated and exempt lines, credit notes, foreign currency |
| Advanced | Several countries per tenant, mixed supplies per invoice, real estate or special schemes, group VAT registration |

## Rules

### Minimum — always, never cut

- Amounts are integer halalas (`SAR`, exponent 2, `backend/data/money.md`). Compute with `VatExclusive` / `VatInclusive` from `domains/billing/vat-egypt.md` and the rate from `TaxRates`; no second VAT function.
- `TaxRates` rows are country-coded (`SA_S`, `SA_Z`, `SA_E`) with `EffectiveFrom`, seeded only after the accountant confirms them; a past invoice is never recomputed with today's rate.
- Each line stores `NetMinor`, `VatRateBps`, `VatMinor`, `GrossMinor`, `TaxCategory` (`S` standard, `Z` zero-rated, `E` exempt, `O` out of scope) and `ExemptionReasonCode` with its text when the category is `Z`, `E` or `O`; the invoice stores the sums with a `CHECK`.
- The seller's VAT number is validated at the edge: 15 digits, first and last digit `3` (the rule ZATCA's e-invoicing validation applies, BR-KSA-40 as reported by integrators) → otherwise `400 VALIDATION_FAILED` with `Code: "vat_number_invalid"`. A buyer's VAT number, when present, follows the same rule. Digits are normalised with `AsciiDigits` first.
- An issued invoice is immutable; corrections are credit or debit notes referencing the original invoice and stating the reason.
- Every query and update filters by `TenantId`; another tenant's invoice id → `404`.

### Standard — adds

- Invoice type at issue: a standard tax invoice when the buyer is VAT-registered (B2B) or asks for one with their details; a simplified tax invoice for consumers (B2C). The type is stored and never changed after issue; it decides clearance or reporting in `saudi-zatca-e-invoicing.md`.
- Inclusive prices (common in retail) use `VatInclusive` per line; the invoice records `PricesIncludeVat`.
- Invoices are in Arabic (bilingual allowed) per the accountant's confirmation; product names and the seller name have Arabic fields.
- Foreign-currency invoices store the document currency amounts and the VAT amount in SAR with the exchange rate used and its source date (`domains/accounting/multi-currency.md`).
- Discounts reduce `Net` per line before VAT (allocated across lines first, `domains/billing/coupons.md`); a document-level discount is allocated to lines, never subtracted after tax.
- The issue date and time are stored as an instant; the tax date shown is the `Asia/Riyadh` local date.
- Numbering is gapless per tenant, branch or device as the e-invoicing setup needs (`backend/data/ids-and-numbers.md`); taken last in the issuing transaction.

### Advanced — adds

- Real estate supplies, group registrations, special schemes and transitional rules for contracts spanning a rate change: each is an accountant-confirmed rule row with its effective date, never inferred.
- Multi-country tenants pick the tax engine by the seller entity's country (`domains/mena/multi-country-localisation.md`).

## Facts to confirm (dated)

| Fact | Value at the time of writing (2026-12) | Status |
|---|---|---|
| Standard rate | 15% from 2020-07-01 (5% from 2018-01-01) | Widely published; confirm before seeding |
| Mandatory / voluntary registration threshold | SAR 375,000 / SAR 187,500 annual supplies | Confirm with the accountant |
| VAT number shape | 15 digits, first and last `3` | ZATCA e-invoicing rule as reported by integrators |
| Tax categories | `S`, `Z`, `E`, `O` with ZATCA exemption reason codes | ZATCA data dictionary: confirm the current code list |
| Language, issue deadline, foreign-currency rules | Arabic required; deadline and SAR conversion per the regulations | Confirm with the accountant |

## Edge cases

| Case | Expected behaviour |
|---|---|
| Exclusive line 100.00 SAR at 15% | VAT 15.00, gross 115.00 |
| Inclusive shelf price 115.00 SAR | VAT 15.00 (`115 × 15 ÷ 115`, rounded once), net 100.00 |
| Three inclusive lines of 9.99 SAR | VAT per line 1.30, invoice VAT 3.90; the sum of lines, never recomputed on the total |
| Export line, zero-rated | `TaxCategory = 'Z'`, rate 0, an exemption reason code and text; not a missing rate |
| Seller VAT number `310122393500004` | `400 VALIDATION_FAILED`, `vat_number_invalid` (last digit not 3) |
| Consumer later asks for a tax invoice with their company VAT number | The simplified invoice stays; issue a credit note and a standard tax invoice per the accountant's rule |
| Invoice in USD | Lines in USD; VAT also stored in SAR with the rate and its date |
| Old invoices imported without categories | Migrated with category `S` only where the stored rate is the standard rate; others flagged for the accountant |
| Staff tries to edit the amount of an issued invoice, or issues another tenant's draft | `409 INVOICE_NOT_DRAFT` from the status check; another tenant's id → `404 INVOICE_NOT_FOUND` |
| Data at 100×: 300,000 simplified invoices a day across 200 POS devices | Per-device counters and per-line integer math; no rate lookup per line (rates cached per day); totals written once at issue |
| Twice / parallel: two requests issue the same draft | Conditional `UPDATE … WHERE "Status" = 'draft'`; one wins, the other `409` |

## Example — Standard, Bun

```ts
import { VatExclusive, VatInclusive } from "@app/billing/Vat"
import { AsciiDigits } from "@app/contracts/Digits"

const VatNumberInvalid = () => new AppError("VALIDATION_FAILED", 400, [{ Field: "VatNumber", Code: "vat_number_invalid" }])

export function ParseSaudiVatNumber(Input: string) {
  if (Input.length > 32) throw VatNumberInvalid()
  const Clean = AsciiDigits(Input).replace(/[\s-]/g, "")
  if (!/^3[0-9]{13}3$/.test(Clean)) throw VatNumberInvalid()
  return Clean
}

type TLineInput = { AmountMinor: bigint; RateBps: bigint; Category: "S" | "Z" | "E" | "O"; ExemptionReasonCode?: string }

export function SaudiLine(Line: TLineInput, PricesIncludeVat: boolean) {
  if (Line.Category !== "S" && !Line.ExemptionReasonCode) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "ExemptionReasonCode", Code: "required" }])
  if (Line.Category !== "S" && Line.RateBps !== 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "RateBps", Code: "must_be_zero" }])
  const Amounts = PricesIncludeVat ? VatInclusive(Line.AmountMinor, Line.RateBps) : VatExclusive(Line.AmountMinor, Line.RateBps)
  return { ...Amounts, VatRateBps: Line.RateBps, TaxCategory: Line.Category, ExemptionReasonCode: Line.ExemptionReasonCode ?? null }
}
```

The rate passed in comes from the `TaxRates` row in force at the invoice's tax date. Checked under Bun 1.4 with `VatExclusive` and `VatInclusive` from `vat-egypt.md`: 10000n exclusive at 1500n gives VAT 1500n and gross 11500n; 11500n inclusive gives VAT 1500n and net 10000n; 999n inclusive gives VAT 130n; `310122393500003` passes and `310122393500004` fails.

## Verify

- [ ] `[M]` No `0.15` or `1.15` literal in the codebase; rates come from `TaxRates`.
- [ ] `[M]` Every non-`S` line has an exemption reason code (database `CHECK`).
- [ ] `[S]` A simplified invoice cannot be turned into a standard one by editing; the credit-note path works.
- [ ] `[S]` A USD invoice shows VAT in SAR with the stored rate.

## Pitfalls

- **Copying the Egyptian rate constant and changing 14 to 15** → past invoices recomputed and audits fail → dated country-coded rows.
- **Zero-rated stored as a missing rate** → ZATCA rejects the line and reports misstate the category → explicit category and reason.
- **Discount subtracted after tax** → VAT on the wrong base → allocate to lines first.

## Related

`domains/mena/saudi-zatca-e-invoicing.md` · `domains/billing/vat-egypt.md` · `backend/data/money.md` · `domains/accounting/credit-notes.md` · `domains/accounting/multi-currency.md` · `domains/mena/multi-country-localisation.md`
