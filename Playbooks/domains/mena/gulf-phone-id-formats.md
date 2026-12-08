# Gulf phone numbers and national ID formats

- **Situation:** customers or employees in Saudi Arabia, the UAE, Kuwait, Qatar, Bahrain or Oman; "05xxxxxxxx" Saudi and Emirati mobiles, 8-digit Kuwaiti and Qatari numbers with no leading zero, Saudi national ID vs iqama, Emirates ID `784-…`, Kuwaiti civil ID, Qatari QID, Bahraini CPR, an Egyptian app opening to Gulf customers, "الرقم السعودي مش بيتقبل".
- **Skip when:** the app is Egypt-only: `domains/egypt/phone-numbers.md` and `domains/egypt/national-id.md`. Identity verification with a provider is `domains/fintech/kyc-onboarding.md`.
- **Decision:** phones are stored once in E.164 by the same `NormalizePhone` used for Egypt, fed with an international string built from the country the user picked (the dial code plus the local number without its trunk zero) and then checked to belong to that country; Gulf IDs are typed `(IdType, Country, Value)` digit strings checked only for the length and fixed prefixes in the dated table below, never by a guessed check digit and never mined for birth dates, and stored encrypted with a keyed hash like the Egyptian national ID. Codes and the table are defaults when the project has none; the owner's KYC rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Gulf phone numbers as contact fields |
| Standard | Phone login or OTP across countries, Gulf IDs collected for HR, contracts or KYC |
| Advanced | Verified identity through national services or KYC providers, per-country ID rules |

## Rules

### Minimum — always, never cut

- One phone function: `NormalizePhone` from `domains/egypt/phone-numbers.md`. For a country picked in the form, build `+<dial code><local without one leading 0>` and pass that; a number typed with `+` or `00` goes in as typed. No second parser, no per-country regex.
- After normalising, the parsed country must equal the picked country (`400 VALIDATION_FAILED`, `Code: "phone_country_mismatch"`); `NormalizePhone` returns `Type: "Foreign"` for non-Egyptian numbers, so mobile vs landline comes from `parsePhoneNumberFromString(Phone).getType()` on the stored E.164 value (`libphonenumber-js/max`).
- The country list (dial code, flag, allowed for OTP) is a reference table; OTP is sent only to countries the owner allows (`backend/auth/otp.md`, `security/sms-pumping-otp-fraud.md`).
- IDs are strings, never numbers; normalise with `AsciiDigits` (`frontend/arabic-latin-numerals.md`) and remove spaces and dashes; inputs over 32 characters → `400 VALIDATION_FAILED`.
- ID checks are length and fixed prefixes only (table). No check digit: no official algorithm was confirmed for any of these IDs (2026-12); a guess rejects real people. Failure → `400 VALIDATION_FAILED` with `Code: "id_invalid_format"` or `"id_invalid_prefix"`, never echoing the value.
- Never derive a birth date or nationality from a Gulf ID: the UAE authority has said the year-like part of the Emirates ID does not necessarily match the birth year.
- Storage, masking and lookup follow `security/personal-data.md`: encrypted value, keyed hash, unique `(TenantId, IdType, Country, IdHash)`, masked in lists, never in logs or URLs.

### Standard — adds

- Saudi residents may hold a national ID (citizens) or an iqama (residents): both are 10 digits, first digit `1` and `2` respectively; the form asks for the type and checks the first digit against it.
- Expiry dates on Gulf IDs are often printed in Hijri on Saudi documents: store the Gregorian date converted with `FromHijri` and keep the printed Hijri text (`domains/egypt/hijri-dates.md`).
- Old rows: run the checks as a report first; flag, never block reads.

### Advanced — adds

- National verification services (Absher/Nafath, UAE PASS and others) are integrations through a provider; their result is evidence stored with its reference, never overwriting typed data.

## ID formats (not from an official specification: confirm with the issuing authority or the KYC provider before enforcing more)

| Country | ID | Rule enforced | Source status (2026-12) |
|---|---|---|---|
| Saudi Arabia | National ID / iqama | 10 digits; first `1` (citizen) or `2` (resident) | Widely documented by guides, not an official spec we found |
| UAE | Emirates ID | 15 digits, starts `784` (UAE's ISO numeric code) | 15 digits confirmed in press; `784` prefix commonly seen, not confirmed by the authority in what we checked: warn, do not reject |
| Kuwait | Civil ID | 12 digits | Tax and identity guides |
| Qatar | QID | 11 digits | Microsoft Purview pattern and guides |
| Bahrain | CPR | 9 digits (includes a check digit; algorithm not confirmed) | Guides |
| Oman | Civil number | Digits only, 1–12 as a sanity cap | Length not confirmed |

## Edge cases

| Case | Expected behaviour |
|---|---|
| Saudi picked, `0501234567` or `٠٥٠١٢٣٤٥٦٧` | `+966501234567`, mobile |
| Saudi picked, `+966 50 123 4567` | Same value; one unique key |
| UAE picked, `042345678` | `+97142345678`, landline; refused as an OTP target (`400 VALIDATION_FAILED`, `phone_not_mobile`) |
| Kuwait picked, `50012345` (no trunk zero) | `+96550012345`, mobile |
| Saudi picked, `+201012345678` typed | `400 VALIDATION_FAILED`, `phone_country_mismatch` |
| Saudi picked, `05012345` (too short) | `400 VALIDATION_FAILED` (`invalid_format`) from `NormalizePhone` |
| Saudi iqama type with `1012345678` | `400 VALIDATION_FAILED`, `id_invalid_prefix` |
| Emirates ID `784-1990-1234567-1` | Stored `784199012345671`; birth year not derived |
| Emirates ID of 15 digits not starting with `784` | Saved with a warning for the reviewer; not rejected |
| Script enumerates IDs on a lookup endpoint | Rate limited per account and IP; lookup only for staff with the permission, tenant-filtered; answer masked or `404` |
| Data at 100×: 3 million customers across six countries | Unique index on `("TenantId", "Phone")` and on the ID keyed hash; validation is pure CPU |
| Twice / parallel: two sign-ups with the same Saudi number in different formats | Both normalise to `+966501234567`; the unique index keeps one account |

## Example — Standard, Bun

```ts
import { parsePhoneNumberFromString } from "libphonenumber-js/max"
import { NormalizePhone } from "@app/contracts/Phone"
import { AsciiDigits } from "@app/contracts/Digits"

const DialCodes = { EG: "+20", SA: "+966", AE: "+971", KW: "+965", QA: "+974", BH: "+973", OM: "+968" } as const
type TCountry = keyof typeof DialCodes

export function PhoneForCountry(Country: TCountry, Input: string) {
  const Trimmed = Input.trim()
  const International = /^(\+|00|٠٠|۰۰)/.test(Trimmed) ? Trimmed : `${DialCodes[Country]}${Trimmed.replace(/^[0٠۰]/, "")}`
  const { Phone } = NormalizePhone(International)
  const Parsed = parsePhoneNumberFromString(Phone)!
  if (Parsed.country !== Country) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Phone", Code: "phone_country_mismatch" }])
  const Kind = Parsed.getType()
  return { Phone, Country, Type: Kind === "MOBILE" ? "Mobile" : Kind === "FIXED_LINE" ? "Landline" : "Other" }
}

type TGulfId = "SA_NationalId" | "SA_Iqama" | "AE_EmiratesId" | "KW_CivilId" | "QA_Qid" | "BH_Cpr" | "OM_CivilId"
const IdRules: Record<TGulfId, { Min: number; Max: number; Prefix?: RegExp }> = {
  SA_NationalId: { Min: 10, Max: 10, Prefix: /^1/ },
  SA_Iqama: { Min: 10, Max: 10, Prefix: /^2/ },
  AE_EmiratesId: { Min: 15, Max: 15 },
  KW_CivilId: { Min: 12, Max: 12 },
  QA_Qid: { Min: 11, Max: 11 },
  BH_Cpr: { Min: 9, Max: 9 },
  OM_CivilId: { Min: 1, Max: 12 },
}

export function ParseGulfId(Type: TGulfId, Input: string) {
  if (Input.length > 32) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "IdNumber", Code: "too_big", Params: { Max: 32 } }])
  const Id = AsciiDigits(Input).replace(/[\s-]/g, "")
  const Rule = IdRules[Type]
  if (!Rule) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "IdType", Code: "invalid_value" }])
  if (!/^[0-9]+$/.test(Id) || Id.length < Rule.Min || Id.length > Rule.Max) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "IdNumber", Code: "id_invalid_format" }])
  if (Rule.Prefix && !Rule.Prefix.test(Id)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "IdNumber", Code: "id_invalid_prefix" }])
  return { Id, Warning: Type === "AE_EmiratesId" && !Id.startsWith("784") ? "UNUSUAL_PREFIX" : null }
}
```

`PhoneForCountry` builds the input; `NormalizePhone` still does the digit mapping, cleaning and validation. Checked under Bun 1.4 with `libphonenumber-js` (max metadata) and `NormalizePhone` copied from `phone-numbers.md`: the six Gulf phone rows above plus Qatar `33123456`, Bahrain `36001234`, Oman `92123456` and Egypt `01012345678` give the stated E.164 values and types; the mismatch and short-number rows throw; the ID rows give the stated results; an unknown ID type is a `400`, not a crash.

## Verify

- [ ] `[M]` No module other than `NormalizePhone` parses phone numbers; a grep for `parsePhoneNumberFromString(` with a region finds only it.
- [ ] `[M]` No code reads a birth date or check digit from a Gulf ID.
- [ ] `[S]` The same Saudi number typed in three formats hits one unique key.
- [ ] `[A]` A provider verification mismatch goes to manual review.

## Pitfalls

- **Default region `EG` for a Saudi `05…` number** → parsed as an invalid Egyptian number → build the international string from the picked country.
- **Rejecting Emirates IDs without `784`** → real cards refused if the pattern ever differs → warn only.
- **Birth year from the Emirates ID** → wrong ages → collect the birth date.

## Related

`domains/egypt/phone-numbers.md` · `domains/egypt/national-id.md` · `frontend/phone-input.md` · `security/personal-data.md` · `domains/fintech/kyc-onboarding.md` · `domains/mena/multi-country-localisation.md`
