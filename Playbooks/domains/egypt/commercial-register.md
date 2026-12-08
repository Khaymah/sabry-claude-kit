# Egyptian commercial register (السجل التجاري)

- **Situation:** collecting a company's or trader's commercial register on vendor, supplier, B2B customer or tenant sign-up; "رقم السجل التجاري", the register office, the extract date ("مستخرج حديث"), expiry and renewal, the same register number from two different offices, a register that expired while the vendor is still selling, legal form and activity, "السجل منتهي".
- **Skip when:** the app only stores a company name for invoices; the tax id is `domains/egypt/tax-registration-validation.md`. The document review flow (upload, versions, approve, reject) is `domains/marketplace/vendor-onboarding.md` and `domains/hr/employee-documents.md`; this file is the data shape and the rules that are specific to the register.
- **Decision:** a commercial register is identified by the pair (issuing office, number), never the number alone, stored as text after digit normalisation with no format or check-digit rule beyond a length cap; the document's dates (registration, expiry if printed, extract issue date) are `date` columns typed from the uploaded document and checked by a reviewer, and expiry or a stale extract changes the party's status through a dated job. Status names, the extract age and the suspension rule are defaults when the project has none; the owner's lawyer or accountant decides what the business requires.

## Levels

| Level | Pick when |
|---|---|
| Minimum | The register number is printed on documents or kept for reference |
| Standard | Vendors, suppliers or B2B customers are approved on it: office, dates, reviewer, expiry job |
| Advanced | Many tenants or regulated onboarding: register history, branch registrations, legal-form rules, periodic re-checks |

## Rules

### Minimum — always, never cut

- Store `CrNumber text` and `CrOfficeId` (a reference table of offices seeded by a migration and confirmed by the owner); numbers are issued per office, so the same number can belong to two businesses in two offices.
- Normalise with `AsciiDigits` (`frontend/arabic-latin-numerals.md`), trim, remove spaces; accept digits only, 1 to 12 characters. The cap is a sanity bound, not a published format: no official format or check digit was found (2026-12), so nothing stricter is enforced. Failure → `400 VALIDATION_FAILED` with `Details: [{ Field: "CrNumber", Code: "invalid_format" }]`.
- Never infer anything from the number (governorate, age, legal form). Those are separate fields typed from the document.
- The uploaded register copy is a private file (`backend/files/signed-urls-storage.md`), readable by the party's own users and reviewers with the permission, tenant-filtered; another tenant's file or party id → `404`.
- Input fields are length-capped at the edge (trade name 200, activity 500); above → `400 VALIDATION_FAILED`.

### Standard — adds

- `CommercialRegisters (Id, TenantId, PartyId, CrOfficeId, CrNumber, TradeName, LegalForm, Activity, RegisteredOn date, ExpiresOn date NULL, ExtractIssuedOn date, FileId, Status, ReviewedBy, ReviewedAt, Version)`. Dates are what the document says, typed by the submitter and confirmed by the reviewer; `ExpiresOn` is null when the document prints none.
- `LegalForm` from a reference list (sole proprietorship, partnership, LLC, JSC and others the lawyer confirms); required documents per form are configuration rows (`domains/marketplace/vendor-onboarding.md`).
- Many banks and platforms ask for an extract issued within a recent period. The maximum age is a dated `SystemSettings` row (default 90 days) checked against `ExtractIssuedOn` at review; an older extract → `422 CR_EXTRACT_TOO_OLD`.
- Duplicates: equal `(TenantId, CrOfficeId, CrNumber)` on another active party is flagged to the reviewer with the other party's name; not auto-rejected (a group's branches and re-registrations exist). Equal number with a different office is not a duplicate.
- Expiry: a daily job in `Africa/Cairo` sets `Expired` the day after `ExpiresOn` and applies the owner's rule (default: stop new sales or payouts, keep existing orders); it is idempotent per `(TenantId, RegisterId, Day)`. Reminders go out 30 and 7 days before (`backend/workflows/scheduled-jobs.md`).
- A changed register (new number, new legal form) is a new version reviewed again; the approved version keeps serving until the new one is approved, and issued invoices keep their snapshot.

### Advanced — adds

- Register history per party with who approved each version (`backend/data/audit-log.md`).
- Branch registrations as child rows of the main register, each with its own office and dates.
- Periodic re-check: parties whose extract is older than the setting are asked for a new one before payouts.

## Facts to confirm (dated)

| Fact | Value used | Status (2026-12) |
|---|---|---|
| Number format, length, check digit | None beyond digits, 1–12 characters | No official format found: do not tighten without the lawyer |
| Renewal period and whether the expiry is printed | Typed from the document | Confirm with the lawyer |
| Accepted extract age | 90 days default | Business policy; banks set their own |
| Saudi register numbers (for Gulf parties) | Free text with country | Reported reforms in 2025 (unified 10-digit numbers starting with 7, no annual renewal): confirm before validating; see `domains/mena/multi-country-localisation.md` |

## Edge cases

| Case | Expected behaviour |
|---|---|
| Number `١٢٣٤٥` from office "الجيزة" | Stored `12345` with the office id; display uses the stored office name |
| Same number `12345` from Cairo and from Alexandria offices | Two different registers; no duplicate flag |
| Same office and number on another active vendor | Saved and flagged to the reviewer with the other vendor's name; not rejected |
| Letters, 13+ digits or an empty number | `400 VALIDATION_FAILED`, `Code: "invalid_format"` on `CrNumber` |
| Extract dated 2026-07-01 reviewed on 2026-12-03 with a 90-day setting | `422 CR_EXTRACT_TOO_OLD`; vendor asked for a fresh extract |
| `ExpiresOn` 2026-12-31 | Valid through that Cairo day; `Expired` on 2027-01-01 by the job; sales stop per the owner's rule |
| Vendor uploads a renewed register while the old one is still valid | New version `Pending`; old one keeps the vendor active until approval |
| Old vendors imported without office or dates | Flagged `Incomplete`; asked to complete before the next payout; reads unaffected |
| Vendor user requests another vendor's register file by id | `404`; the file is fetched through the party with `TenantId` and owner checks |
| Data at 100×: 50,000 vendors, nightly expiry job | Job reads index `("Status", "ExpiresOn")` for `ExpiresOn < today`, updates in batches of 1,000; reminders through the outbox, one per register and threshold |
| Twice / parallel: two reviewers approve the same version | Conditional `UPDATE … WHERE "Status" = 'Pending' AND "Version" = $v`; the second gets `409 CR_ALREADY_REVIEWED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { AsciiDigits } from "@app/contracts/Digits"

const CrInvalid = () => new AppError("VALIDATION_FAILED", 400, [{ Field: "CrNumber", Code: "invalid_format" }])

export function ParseCrNumber(Input: string) {
  if (Input.length > 40) throw CrInvalid()
  const Clean = AsciiDigits(Input).replace(/\s/g, "")
  if (!/^[0-9]{1,12}$/.test(Clean)) throw CrInvalid()
  return Clean
}

export async function ApproveRegister(TenantId: string, RegisterId: string, Version: number, ReviewerId: string, Today: string) {
  const MaxAge = await SettingNumber(TenantId, "CrExtractMaxAgeDays")
  const [Reg] = await db.select({ ExtractIssuedOn: CommercialRegisters.ExtractIssuedOn }).from(CommercialRegisters)
    .where(and(eq(CommercialRegisters.TenantId, TenantId), eq(CommercialRegisters.Id, RegisterId)))
  if (!Reg) throw new AppError("CR_NOT_FOUND", 404)
  if (DaysBetween(Reg.ExtractIssuedOn, Today) > MaxAge) throw new AppError("CR_EXTRACT_TOO_OLD", 422)
  const Done = await db.update(CommercialRegisters)
    .set({ Status: "Approved", ReviewedBy: ReviewerId, ReviewedAt: sql`now()` })
    .where(and(eq(CommercialRegisters.TenantId, TenantId), eq(CommercialRegisters.Id, RegisterId),
      eq(CommercialRegisters.Status, "Pending"), eq(CommercialRegisters.Version, Version)))
    .returning({ Id: CommercialRegisters.Id })
  if (Done.length === 0) throw new AppError("CR_ALREADY_REVIEWED", 409)
}
```

`Today` is the Cairo local date from the injected clock (`backend/data/time-zones.md`); `DaysBetween` works on `YYYY-MM-DD` strings. Checked under Bun 1.4: `ParseCrNumber("١٢٣٤٥")` is `12345`; `"12a45"`, `""` and 13 digits throw `VALIDATION_FAILED`; on PostgreSQL 16 the conditional approve updates one row and a replay updates none.

## Verify

- [ ] `[M]` No unique index or lookup uses `CrNumber` without `CrOfficeId`.
- [ ] `[M]` No code parses meaning out of the number.
- [ ] `[S]` The expiry job run twice on the same day changes nothing the second time.
- [ ] `[S]` A stale extract is refused at approval with `422 CR_EXTRACT_TOO_OLD`.

## Pitfalls

- **Unique on the number alone** → a real business blocked because another office issued the same number → office plus number.
- **Invented format regex** → valid registers rejected → length cap only.
- **Expiry compared in UTC** → vendors suspended two hours early → Cairo local date.

## Related

`domains/marketplace/vendor-onboarding.md` · `domains/egypt/tax-registration-validation.md` · `domains/hr/employee-documents.md` · `backend/workflows/scheduled-jobs.md` · `backend/data/audit-log.md`
