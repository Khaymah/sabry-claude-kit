# Egyptian phone numbers

- **Situation:** storing customer, employee or user phone numbers, login by phone, duplicate customers with the same number written differently, landlines, the number to send an OTP or WhatsApp message to, a user changing their number, importing an old customer list, "العميل متسجل مرتين بنفس الرقم".
- **Skip when:** the only use is a one-off SMS send: parsing and sending rules are in `domains/messaging/sms.md`, OTP rules in `backend/auth/otp.md`. This file covers storage, identity and duplicates.
- **Decision:** every phone is stored once in E.164 (`+201012345678`) with a type (`Mobile`, `Landline`, `Foreign`) and a `VerifiedAt`; uniqueness is a per-tenant unique index on the E.164 value only where the phone identifies someone (login, OTP target), while contact phones may repeat and raise a duplicate suggestion; an OTP goes only to a verified mobile already on the account, and changing that number requires an OTP to the new number plus re-authentication. Codes and the verification age are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Phone as a contact field: one normalised column, validation, masking |
| Standard | Phone login or OTP, customer de-duplication, number change flow, legacy import |
| Advanced | Recycled-number protection, several phones per person, operator lookup through a provider |

## Rules

### Minimum — always, never cut

- Normalise at the edge with `libphonenumber-js`, default region `EG`, after mapping Arabic-Indic digits (`domains/messaging/sms.md` lists the accepted input forms). Store E.164 in `Phone text`; there is no second "raw" column used for lookups.
- Egyptian mobiles are `+20 1x` with `x` in `0`, `1`, `2`, `5` and 8 more digits. Landlines (`+20 2…` for Cairo and Giza, other area codes elsewhere) are valid contact numbers but are `Landline` type.
- Never infer the operator from the prefix: numbers are portable between operators, so `010` is not proof of Vodafone. Wallet and carrier routing ask the user or a provider.
- Display is formatting only (`0101 234 5678` or `+20 …`), always in an LTR span inside Arabic text (`frontend/rtl-i18n.md`); lists show a masked value (`security/personal-data.md`).
- Search by phone uses a digits-only indexed column (`backend/data/search.md`).
- Every lookup and uniqueness check includes `TenantId` (`backend/data/multi-tenancy.md`). Input longer than 32 characters is `400 VALIDATION_FAILED` (`too_big`) before parsing; an unparseable number is `400 VALIDATION_FAILED` with `Details: [{ Field, Code: "invalid_format" }]` (`backend/api/error-format.md`), never a top-level `PHONE_INVALID`.

### Standard — adds

- Login or OTP phones: `UNIQUE ("TenantId", "Phone") WHERE "IsDeleted" = false` on the account table. Customer contact phones have no unique index; an equal E.164 value shows "possible duplicate" with a merge action, never an automatic merge (families and offices share numbers).
- OTP targets only `Mobile` numbers with `VerifiedAt` set, except the verification OTP itself; landlines → `400 VALIDATION_FAILED` with `{ Field: "Phone", Code: "phone_not_mobile" }`.
- Changing the login number: re-authenticate, send an OTP to the new number, swap only after it verifies, notify the old number and email. The old number is released in the same transaction.
- Sign-up with a number already on an account answers exactly like a new sign-up (OTP sent or "check your phone"), so the endpoint does not reveal which numbers are registered; the OTP flow then routes to sign-in.
- Legacy import: normalise each row; failures and ambiguous numbers go to a review list with row numbers (`backend/files/import-export.md`); duplicates are reported before any unique index is added (`backend/data/migrations.md`).

### Advanced — adds

- Recycled numbers: operators reassign inactive numbers. A verification older than the policy age (for example a year) is re-verified before password reset or a payout change; a new owner who proves the number by OTP detaches it from the old account, which is notified by email.
- Several phones per person in a `ContactPhones (OwnerId, Phone, Type, Label, IsPrimary, VerifiedAt)` table with one primary per owner (partial unique index).

## Edge cases

| Case | Expected behaviour |
|---|---|
| `01012345678`, `+201012345678`, `00201012345678`, `1012345678`, `٠١٠١٢٣٤٥٦٧٨` | All stored as `+201012345678`; one unique key, one rate-limit bucket |
| `+20 01012345678` (trunk `0` kept after the country code) | The `0` after `+20` is dropped before validation; stored `+201012345678` |
| Old 10-digit mobile from before Egypt's 2011 change to 11 digits (`0101234567`) | Not guessed: goes to the review list; the old-to-new mapping is applied only if the owner approves a mapping table |
| Landline `0223456789` used as an OTP target | `400 VALIDATION_FAILED`, `phone_not_mobile` |
| Saudi number `+966…` for an Egypt-only service | `400 VALIDATION_FAILED` with `country_not_supported` unless the feature allows foreign numbers; then type `Foreign` |
| Two customers with the same number (husband and wife) | Both saved; duplicate suggestion shown; no automatic merge |
| User changes login number to one used by another account | `409` without revealing the other account's details, or the recycled-number flow (Advanced) after OTP |
| Bot submits sign-ups for thousands of premium-rate foreign numbers (SMS pumping) | OTP sends are limited per number, per IP and per tenant (`backend/auth/otp.md`), and only to countries the owner allows (default Egypt); others → `400` before any SMS |
| Data at 100×: millions of contacts | Btree on `("TenantId", "Phone")` and on the digits column; duplicate report runs as a job with `GROUP BY` |
| Twice / parallel: two sign-ups with the same number at once | Unique index: one account; the second continues as sign-in after OTP |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { parsePhoneNumberFromString } from "libphonenumber-js/max"

export function NormalizePhone(Input: string, Field = "Phone") {
  if (Input.length > 32) throw new AppError("VALIDATION_FAILED", 400, [{ Field, Code: "too_big", Params: { Max: 32 } }])
  const Ascii = Input.replace(/[٠-٩]/g, (D) => String(D.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (D) => String(D.charCodeAt(0) - 0x06f0))
    .replace(/[\s\-().]/g, "").replace(/^00/, "+").replace(/^\+200/, "+20")
  const Parsed = parsePhoneNumberFromString(Ascii, "EG")
  if (!Parsed?.isValid()) throw new AppError("VALIDATION_FAILED", 400, [{ Field, Code: "invalid_format" }])
  const Kind = Parsed.getType()
  const Type = Parsed.country !== "EG" ? "Foreign" : Kind === "MOBILE" ? "Mobile" : "Landline"
  return { Phone: Parsed.number, Type }
}

export async function OtpTarget(TenantId: string, UserId: string) {
  const [Row] = await db.select({ Phone: Users.Phone }).from(Users)
    .where(and(eq(Users.Id, UserId), eq(Users.TenantId, TenantId), eq(Users.PhoneType, "Mobile"), isNotNull(Users.PhoneVerifiedAt)))
  if (!Row) throw new AppError("PHONE_NOT_VERIFIED", 409)
  return Row.Phone
}
```

The `/max` metadata is needed for `getType()`; the default build cannot tell mobile from landline. Callers pass the request's field name (`NormalizePhone(Body.Address, "Address")`) so the `Details` path matches the form, and turn `Landline` or `Foreign` into `phone_not_mobile` or `country_not_supported` where the field needs an Egyptian mobile.

## Verify

- [ ] `[M]` All accepted input forms and Arabic-Indic digits normalise to the same E.164 string in a table test.
- [ ] `[M]` No code derives an operator from the prefix.
- [ ] `[S]` A landline cannot receive an OTP; a changed number becomes active only after its OTP.
- [ ] `[S]` Sign-up with a registered number returns the same response as a new number.
- [ ] `[A]` A stale verification triggers re-verification before password reset.

## Pitfalls

- **Unique index on the raw input** → the same customer three times → E.164 only.
- **Auto-merging customers by phone** → two people's orders combined → suggestion and manual merge.
- **Sending OTP to any number on file** → account takeover through an unverified or landline number → verified mobile only.
- **Operator from prefix** → wrong wallet or carrier routing after porting → ask or look up.

## Related

`domains/messaging/sms.md` · `backend/auth/otp.md` · `frontend/forms.md` · `backend/data/search.md` · `security/personal-data.md` · `backend/files/import-export.md`
