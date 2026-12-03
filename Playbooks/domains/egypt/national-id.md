# Egyptian national ID

- **Situation:** الرقم القومي, a 14-digit national ID field on a sign-up, KYC, employee or patient form; validating it, getting birth date, age, gender or birth governorate from it, duplicates, showing it masked, "الرقم القومي بيقبل اي حاجة".
- **Skip when:** the app never collects the ID; collect it only when a feature needs it today (`security/personal-data.md`).
- **Decision:** the national ID is a 14-character digit string validated at the edge (Arabic-Indic digits mapped, century digit, real past birth date, governorate code from a reference table); birth date, gender and birth governorate are derived from it, never typed separately; storage, masking and lookup follow `security/personal-data.md` (encrypted value plus keyed hash, unique per tenant). Error codes and the uniqueness scope are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | The ID is collected: validation, string type, masking, no logging |
| Standard | The ID drives age or gender rules, duplicates matter, or HR / KYC: encryption, keyed hash, derived fields |
| Advanced | Verified identity (KYC providers, ID card OCR, liveness) |

## Rules

### Minimum — always, never cut

- Layout `C YYMMDD GG SSSS K`: `C` century (`2` = 1900–1999, `3` = 2000–2099), `YYMMDD` birth date, `GG` governorate where the birth was registered (not residence), `SSSS` sequence whose last digit (the 13th of the ID) is the gender, odd = male, even = female, `K` a check digit (no official algorithm is cited in this playbook).
- Governorate codes live in a reference table `NationalIdGovernorateCodes (Code, GovernorateId)` seeded by a migration, never inlined in code. The two-digit codes are not the same as any internal governorate ids; seed them from a source the owner confirms (lists that circulate online are unofficial), including whatever code that source gives for births registered abroad. A missing code is a row, not a deploy.
- Store and transport it as a string. Never `number`, `bigint` or an integer column: it is an identifier, and form inputs must not use `type="number"` (`frontend/forms.md`).
- Normalise at the edge: trim, remove spaces and dashes, map `٠-٩` and `۰-۹` to `0-9`. Then require `^[23]\d{13}$`.
- Validate the birth date is a real calendar date (no 31 February) and not after today in Africa/Cairo; validate the governorate code against the reference table. Failure → `400 VALIDATION_FAILED` with `Details: [{ Field: "NationalId", Code: "invalid_format", Params: { Part } }]`, `Part` being `Format`, `BirthDate` or `Governorate` (`backend/api/error-format.md`).
- Do not reject on the check digit unless the owner supplies an algorithm they have verified; a wrong guess rejects real citizens.
- Never log it, never put it in a URL, an error body or an analytics event (the `400` names the failing part, never echoes the value); lists show a masked value (`security/personal-data.md`). Input longer than 32 characters is rejected before normalising (`too_big`).

### Standard — adds

- Encrypt the value and keep a keyed hash (`HMAC`) for lookup and uniqueness: unique `(TenantId, NationalIdHash)`. Plain SHA-256 is brute-forced in minutes over the 14-digit space.
- Derive `BirthDate` (`date`), `Gender` and `BirthGovernorateId` from the ID at write time; the form does not ask for them. Age is computed on the date of the rule (for example "18 or older on the contract date") in Africa/Cairo.
- Foreign nationals use `IdType` (`NationalId`, `Passport`, `ResidencePermit`) with per-type validation; the national-ID rules apply only to `NationalId`.
- When adding validation to an existing table, first run a report of rows that fail it; flag them for correction, do not block reads or delete them.

### Advanced — adds

- KYC provider or OCR results are compared with the typed ID; a mismatch goes to manual review, never auto-overwrites.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `"٢٩٠٠١٠١٠١٢٣٤٥٦"` (Arabic-Indic digits) or `"2900 1010 1234 56"` | Normalised to `29001010123456`, then validated |
| 13 or 15 digits, letters, or first digit `1` or `4` | `400 VALIDATION_FAILED`, part `Format` |
| Birth part `990231` (31 February) | `400`, part `BirthDate` |
| Century `3`, birth date after today | `400`, part `BirthDate` |
| Governorate code that is not in the reference table | `400`, part `Governorate`; if real IDs fail this way, the table is missing a row: add it, do not drop the check |
| 13th digit `7` | Gender derived as male; any gender typed in the same form is ignored or the field is not shown |
| A minor's ID (born 2015) on an adults-only service | Age from the derived birth date fails the rule → `422` or the project's business-rule status |
| Person registered in Cairo now living in Alexandria | Birth governorate is Cairo; the address comes from the address form, not the ID |
| Old rows with invalid IDs when validation is introduced | Listed in a report and flagged; reads and existing flows keep working |
| Data at 100×: millions of people | Lookup by the indexed keyed hash; never decrypt-and-scan |
| Script tries IDs one by one on a lookup or sign-up endpoint to learn who is registered | Rate limit per account and IP (default 10 lookups a minute); lookup by ID only for staff with the permission, filtered by `TenantId`; the response is a masked record or `404`, and the attempt is audited without the raw ID |
| Twice / parallel: two registrations with the same ID at once | Unique `(TenantId, NationalIdHash)`: one succeeds, the second `409` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function ParseNationalId(Input: string, GovernorateCodes: Set<string>, TodayCairo: string, Field = "NationalId") {
  const Invalid = (Part: string) => new AppError("VALIDATION_FAILED", 400, [{ Field, Code: "invalid_format", Params: { Part } }])
  if (Input.length > 32) throw new AppError("VALIDATION_FAILED", 400, [{ Field, Code: "too_big", Params: { Max: 32 } }])
  const Id = Input.trim().replace(/[\s-]/g, "")
    .replace(/[٠-٩]/g, (D) => String(D.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (D) => String(D.charCodeAt(0) - 0x06f0))
  if (!/^[23]\d{13}$/.test(Id)) throw Invalid("Format")
  const Year = (Id[0] === "2" ? 1900 : 2000) + Number(Id.slice(1, 3))
  const BirthDate = `${Year}-${Id.slice(3, 5)}-${Id.slice(5, 7)}`
  const Parsed = new Date(`${BirthDate}T00:00:00Z`)
  if (Number.isNaN(Parsed.getTime()) || Parsed.toISOString().slice(0, 10) !== BirthDate || BirthDate > TodayCairo)
    throw Invalid("BirthDate")
  const GovernorateCode = Id.slice(7, 9)
  if (!GovernorateCodes.has(GovernorateCode)) throw Invalid("Governorate")
  return { NationalId: Id, BirthDate, GovernorateCode, Gender: Number(Id[12]) % 2 === 1 ? "Male" : "Female" }
}

export const MaskNationalId = (Id: string) => `${Id.slice(0, 1)}${"*".repeat(9)}${Id.slice(-4)}`
```

`GovernorateCodes` is loaded once from the reference table and cached; `TodayCairo` comes from the injected clock (`backend/data/time-zones.md`).

## Verify

- [ ] `[M]` The column is `text`/`varchar(14)`, the form field is not `type="number"`.
- [ ] `[M]` Fixtures cover each failing part, Arabic-Indic input and a 31 February date.
- [ ] `[S]` The same ID typed with Arabic and ASCII digits hits the unique constraint.
- [ ] `[S]` Logs and error reports from a failing request contain no ID.

## Pitfalls

- **Numeric column or `parseInt`** → formatting lost, IDs exposed to float rounding in JSON clients → string.
- **Regex-only validation** → `29902310000000` accepted → check the date and the governorate.
- **Guessed check-digit algorithm** → real citizens rejected → skip unless verified.
- **Birth governorate used as residence** → wrong delivery zone or branch → separate address.

## Related

`security/personal-data.md` · `frontend/forms.md` · `backend/data/time-zones.md` · `domains/egypt/addresses-governorates.md` · `domains/hr/employee-documents.md`
