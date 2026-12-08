# Egyptian tax registration number

- **Situation:** رقم التسجيل الضريبي / رقم البطاقة الضريبية on a customer, supplier or vendor; the receiver id on a B2B e-invoice, "الفاتورة اترفضت عشان الرقم الضريبي", a supplier for withholding tax, individuals and foreign buyers without an Egyptian number, the same company entered twice, branches sharing one number.
- **Skip when:** the app never issues tax invoices, withholds tax or onboards companies. The e-invoice submission lifecycle is `domains/accounting/e-invoice-egypt.md`; vendor document review is `domains/marketplace/vendor-onboarding.md`.
- **Decision:** a party's tax identity is a typed pair `(TaxIdType, TaxId)` stored as an ASCII digit string: `EgTaxRegistration` (9 digits, as widely documented; confirm), `NationalId` for resident individuals, `ForeignVat` for foreign buyers, matching the ETA receiver types `B`, `P`, `F`; the format is checked at the edge, existence is proven only by the authority (an e-invoice validation result or the owner's manual check), and no check digit is guessed. Error codes, the dash display and the duplicate policy are defaults when the project has none; the owner's accountant decides which parties must have which id.

## Levels

| Level | Pick when |
|---|---|
| Minimum | The number is printed on invoices or quotes: one typed field, format check, stored as text |
| Standard | B2B e-invoices, withholding tax, vendor onboarding: type per party, duplicate report, verification status |
| Advanced | Many tenants and suppliers: verification history from ETA results, a review queue for ids the authority rejected |

## Rules

### Minimum — always, never cut

- Normalise at the edge with `AsciiDigits` (`frontend/arabic-latin-numerals.md`), then remove spaces and dashes; inputs over 32 characters are `400 VALIDATION_FAILED` before normalising.
- `EgTaxRegistration` must match `^[0-9]{9}$` after normalising; otherwise `400 VALIDATION_FAILED` with `Details: [{ Field: "TaxId", Code: "invalid_format" }]`, never echoing the value. Third-party guides agree on 9 digits shown as `XXX-XXX-XXX`; the ETA SDK invoice v1.0 page (checked 2026-12) states no length and its only sample id has 11 digits, so the length lives in one constant the owner can confirm.
- Store as `text`, never a number: leading zeros and the dash display must survive, and JSON clients must not turn it into a float.
- No check-digit validation: no official algorithm is published in the ETA material checked. A guessed one rejects real companies.
- Display with dashes (`123-456-789`) inside an LTR isolate; store without them.
- Every read, update and lookup filters by `TenantId` (`backend/data/multi-tenancy.md`); another tenant's party id → `404`.

### Standard — adds

- `TaxIdType` enum per party: `EgTaxRegistration`, `NationalId` (validated by `ParseNationalId` from `domains/egypt/national-id.md`, encrypted there), `ForeignVat` (free text up to 30 characters, letters and digits only), `None`. The e-invoice receiver type is derived from it: `B`, `P`, `F`. The ETA SDK (invoice v1.0) says a business in Egypt must use its registration number, a resident must use the national ID and a foreign buyer the foreign company's VAT id.
- A national id for a `P` receiver is required only above a value threshold the authority sets (the SDK validation rules name the threshold but not its value); keep the value in a dated `SystemSettings` row confirmed by the accountant.
- `TaxIdVerifiedAt` and `TaxIdVerifiedBy` (`EtaValidDocument`, `Manual`) on the party: set when a submitted document with that receiver id comes back valid, or when staff tick it after checking the tax card. Unverified ids still save; the UI shows the state.
- Duplicates: no unique index, because branches and divisions of one company share the number. Equal `(TenantId, TaxIdType, TaxId)` on a new party shows "possible duplicate" with the existing name; merging is manual (`domains/crm/contacts-dedup.md`).
- Changing the id on a party used by issued invoices changes only future documents; issued invoices keep their snapshot of the receiver (`domains/billing/vat-egypt.md`).
- Adding the format check to old data: report failing rows first, flag them, never block reads (`backend/data/migrations.md`).

### Advanced — adds

- ETA validation errors that name the receiver id flag the party `TaxIdRejected` and open a review task; the next invoice to that party warns before issue.
- Supplier ids for withholding tax and their certificates follow `domains/accounting/withholding-tax-egypt.md`; the same party row and type are used.

## Facts to confirm (dated)

| Fact | Value used | Status (2026-12) |
|---|---|---|
| Egyptian tax registration length | 9 digits | Third-party guides; not stated in the ETA SDK pages checked: confirm with the accountant |
| Receiver types on e-invoices | `B` business in Egypt, `P` natural person, `F` foreigner | ETA SDK invoice v1.0 (checked 2026-12) |
| National id threshold for `P` receivers | Set by ETA | Value not published in the SDK validation page: ask the accountant |
| Check digit | None used | No official algorithm found |

## Edge cases

| Case | Expected behaviour |
|---|---|
| `"١٢٣-٤٥٦-٧٨٩"` or `" 123 456 789 "` | Normalised to `123456789`; accepted; shown as `123-456-789` |
| `12345678` (8 digits) or `1234567890` | `400 VALIDATION_FAILED`, `Details: [{ Field: "TaxId", Code: "invalid_format" }]`; the response does not contain the value |
| A 10-digit commercial register number typed in the tax field | Fails the 9-digit format; the message suggests checking the tax card, not the register |
| Resident individual buyer with no tax number | `TaxIdType = NationalId`, receiver type `P`; national-id rules apply |
| Foreign buyer `DE123456789` | `ForeignVat`, receiver type `F`; no Egyptian format check |
| Two branches of one company with the same number | Both saved; duplicate suggestion shown; no automatic merge |
| ETA marks an invoice invalid because of the receiver id | Party flagged `TaxIdRejected`; the invoice follows the resubmission flow of `domains/accounting/e-invoice-egypt.md` |
| Customer's tax number corrected after three invoices were issued | Future invoices use the new id; the three keep their snapshot; a correction needs a credit note and reissue |
| Staff reads or edits a party id from another tenant | `404`; the tenant filter is in the `WHERE` of both the read and the update |
| A 5 KB string or SQL text in the field | `400 VALIDATION_FAILED` on length before any parsing; the value only ever reaches SQL as a bound parameter |
| Data at 100×: 2 million parties | Duplicate check reads index `("TenantId", "TaxIdType", "TaxId")`; the old-data report is a `GROUP BY` job, never a scan per request |
| Twice / parallel: the same party saved twice by a double click | The create carries an idempotency key (`backend/reliability/idempotency.md`); the second returns the first row |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { AsciiDigits } from "@app/contracts/Digits"

export const EgTaxRegistrationLength = 9

export function ParseTaxId(Type: "EgTaxRegistration" | "NationalId" | "ForeignVat", Input: string) {
  if (Input.length > 32) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "TaxId", Code: "too_big", Params: { Max: 32 } }])
  const Clean = AsciiDigits(Input).replace(/[\s-]/g, "").toUpperCase()
  if (Type === "EgTaxRegistration" && !new RegExp(`^[0-9]{${EgTaxRegistrationLength}}$`).test(Clean))
    throw new AppError("VALIDATION_FAILED", 400, [{ Field: "TaxId", Code: "invalid_format" }])
  if (Type === "ForeignVat" && !/^[A-Z0-9]{2,30}$/.test(Clean)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "TaxId", Code: "invalid_format" }])
  return Clean
}

export const ReceiverType = { EgTaxRegistration: "B", NationalId: "P", ForeignVat: "F" } as const

export const FormatEgTaxId = (Id: string) => `${Id.slice(0, 3)}-${Id.slice(3, 6)}-${Id.slice(6)}`
```

`NationalId` input goes through `ParseNationalId` instead (its storage is encrypted, so `ParseTaxId` only cleans it). Checked under Bun 1.4: `ParseTaxId("EgTaxRegistration", "١٢٣-٤٥٦-٧٨٩")` returns `123456789`; 8 and 10 digits throw `VALIDATION_FAILED` with `invalid_format`.

## Verify

- [ ] `[M]` The column is `text`; Arabic-Indic and dashed inputs store the same 9-digit string.
- [ ] `[M]` No code computes a check digit; a grep for the 9 finds only `EgTaxRegistrationLength`.
- [ ] `[S]` A `P` receiver above the configured threshold without a national id is blocked before signing, not after ETA rejects it.
- [ ] `[S]` Editing a party's tax id leaves issued invoices' receiver snapshot unchanged.

## Pitfalls

- **Numeric column** → leading zeros lost, ETA rejects the receiver → text.
- **Unique index on the tax id** → a second branch cannot be created → duplicate suggestion.
- **Treating format-valid as registered** → invoices rejected after issue → verification state from ETA results.

## Related

`domains/accounting/e-invoice-egypt.md` · `domains/billing/vat-egypt.md` · `domains/egypt/national-id.md` · `domains/egypt/commercial-register.md` · `domains/accounting/withholding-tax-egypt.md` · `domains/marketplace/vendor-onboarding.md`
