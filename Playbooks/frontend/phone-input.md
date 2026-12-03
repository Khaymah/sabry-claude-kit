# Phone input

- **Situation:** the phone field on sign-up, checkout, customer and employee forms: Egyptian mobiles typed as `010…`, `+20…`, `0020…` or in Arabic-Indic digits, a country picker for foreign numbers, "the number shows reversed in the Arabic form", autofill from the browser, "it says invalid but the number is right", login or OTP by phone.
- **Skip when:** the number is only displayed (wrap it in an LTR span, `frontend/rtl-i18n.md`). Storage, uniqueness, types and the server's `NormalizePhone`: `domains/egypt/phone-numbers.md`; OTP rules: `backend/auth/otp.md`. This file covers the input component.
- **Decision:** one `PhoneInput` component with `type="tel"`, `inputMode="tel"`, `autoComplete="tel"` and `dir="ltr"`, default country Egypt and no country picker unless the feature accepts foreign numbers; the client maps Arabic-Indic digits, strips spaces and dashes, gives early feedback with `libphonenumber-js/min` (`isValidPhoneNumber`) and formats only on blur; the server's `NormalizePhone` (with `/max` metadata) is the only judge of validity, E.164 form and mobile vs landline. The project's phone component and allowed countries win over the defaults below; server normalisation and not revealing registered numbers stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Egyptian numbers only, a contact phone field |
| Standard | Login or OTP phone, foreign numbers allowed by setting, duplicate hints |
| Advanced | Several phones per person with labels, WhatsApp vs call preference, recycled-number flows |

## Rules

### Minimum — always, never cut

- `type="tel"`, `inputMode="tel"`, `autoComplete="tel"`, `dir="ltr"` with `text-start`; never `type="number"` (drops the leading `0` and `+`).
- Accept what people type: `01012345678`, `+20 10 1234 5678`, `00201012345678`, `٠١٠١٢٣٤٥٦٧٨`, with spaces, dashes or parentheses. Do not block keys; normalise and validate.
- The client check is feedback only; the server normalises with `NormalizePhone` and answers `400 VALIDATION_FAILED` with `Details: [{ Field: "Phone", Code: "PHONE_INVALID" }]` (or `PHONE_NOT_MOBILE`, `PHONE_COUNTRY_NOT_ALLOWED`), mapped onto the field by the same keys the client uses (`frontend/forms.md`).
- Client `maxLength` around 24 characters; the server refuses over 32 before parsing (`domains/egypt/phone-numbers.md`).
- Never infer or show the operator from the prefix (numbers are portable).
- Sign-up and "forgot password" by phone never say "this number is already registered"; the response is the same as for a new number.

### Standard — adds

- Early check with `isValidPhoneNumber(Value, "EG")` from `libphonenumber-js/min` after digit mapping, on blur and submit, not on every key. `/min` checks lengths only (it accepts the old 10-digit `0101234567` and a `+966` number), so Egypt-only fields also check the parsed country, and mobile vs landline and full validity are decided by the server (`/max`).
- Format on blur for readability (national format for `EG`, international otherwise); unformat on focus so editing never fights the caret.
- Country picker only when the feature allows foreign numbers; its options come from the tenant's allowed-countries setting (default Egypt), showing the dial code as text (`+966`), not only a flag emoji (Windows shows letters for flags).
- The field's error says what to fix in words ("Egyptian mobile numbers have 11 digits starting with 01"), not the code.
- After save, show the number as the server stored it (E.164 formatted), so the user sees what was understood.
- Contact phones that already exist for another customer return a duplicate hint from the server ("a customer with this number exists: open"), never a blocking error (`domains/egypt/phone-numbers.md`).
- `libphonenumber-js` loads with the form's chunk, not the shared layout (`frontend/web-performance.md`).

### Advanced — adds

- Several phones per person: a field array with a label (`Mobile`, `Work`, `WhatsApp`) and one primary; at most 5 per person; the server enforces one primary.
- Changing a verified login number runs the OTP-to-new-number flow before the new value shows as active.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `٠١٠١٢٣٤٥٦٧٨`, `+20 10 1234 5678`, `0020 101 234 5678` pasted | Accepted; the server stores `+201012345678` for all three |
| `+20 01012345678` (trunk `0` kept after the code) | Accepted; normalisation drops the `0`; stored `+201012345678` |
| Old 10-digit mobile `0101234567` | The `/min` check lets it pass; the server's `/max` check answers `400 VALIDATION_FAILED` with `Phone` / `PHONE_INVALID`, shown as the 11-digit hint; never guessed into a new number |
| Landline `0223456789` in an OTP or login field | Server `400 VALIDATION_FAILED` with `Phone` / `PHONE_NOT_MOBILE`, shown under the field |
| Saudi `+966…` in an Egypt-only field | No country picker shown; the country refine fails (`PHONE_COUNTRY_NOT_ALLOWED`, "Egyptian numbers only"); server also `400 VALIDATION_FAILED` on `Phone` |
| Browser autofill inserts `+201012345678` | Accepted as is; no reformat while focused |
| Attacker posts a 5,000-character phone or a script tag | Server `400` before parsing; the value is never echoed in the error |
| Attacker probes sign-up to learn which numbers have accounts | Same response and timing for registered and new numbers; rate limits per number and IP (`security/enumeration-attacks.md`) |
| Number inside an Arabic form label or sentence | Input and display are LTR; digits keep their order; the label stays right-aligned |
| Data at 100×: list of 10,000 customers with phones | Display uses the stored E.164 with one cached formatter, masked where the role requires (`security/personal-data.md`); no parsing per row on every render |
| Twice / parallel: Save pressed twice, or two staff add the same number at once | One request per form (pending guard); for contact phones both rows save and both see the duplicate hint; for login phones the unique index gives the second `409` |

## Example — Standard, React + react-hook-form + libphonenumber-js

```tsx
"use client"

import { isValidPhoneNumber, parsePhoneNumberFromString } from "libphonenumber-js/min"

export const CleanPhone = (Value: string) =>
  ArabicToAscii(Value).replace(/[()\-.]/g, "").replace(/^00/, "+").replace(/^\+200/, "+20")

export const EgyptPhoneField = z.string().max(32).transform(CleanPhone)
  .refine((Value) => isValidPhoneNumber(Value, "EG"), { message: "PHONE_INVALID" })
  .refine((Value) => parsePhoneNumberFromString(Value, "EG")?.country === "EG", { message: "PHONE_COUNTRY_NOT_ALLOWED" })

export function PhoneInput({ Id, Label, Field, Error }: PhoneInputProps) {
  const [Focused, SetFocused] = useState(false)
  const Parsed = !Focused && Field.value ? parsePhoneNumberFromString(CleanPhone(Field.value), "EG") : undefined
  const Shown = Parsed?.isValid() ? (Parsed.country === "EG" ? Parsed.formatNational() : Parsed.formatInternational()) : Field.value ?? ""
  return (
    <div>
      <label htmlFor={Id}>{Label}</label>
      <input
        id={Id} type="tel" inputMode="tel" autoComplete="tel" dir="ltr" maxLength={24}
        className="text-start" value={Shown}
        aria-invalid={!!Error} aria-describedby={Error ? `${Id}-error` : undefined}
        onFocus={() => SetFocused(true)}
        onBlur={() => { SetFocused(false); Field.onBlur() }}
        onChange={(Event) => Field.onChange(Event.target.value)}
      />
      {Error && <p id={`${Id}-error`} role="alert">{PhoneMessages.get(Error) ?? PhoneMessages.get("PHONE_INVALID")}</p>}
    </div>
  )
}
```

`ArabicToAscii` is from `frontend/forms.md` (it also removes spaces). `EgyptPhoneField` is used in the client schema for feedback only (a field that allows foreign numbers drops the country refine); the API schema calls the server's `NormalizePhone` from `domains/egypt/phone-numbers.md`, which uses `/max` and returns the type. The form sends the cleaned string; the server's E.164 value comes back in the response. Other stacks: `react-phone-number-input` wraps the same library with a country select; keep the server as the judge and hide the select for Egypt-only fields.

## Verify

- [ ] `[M]` The four input forms in the first two edge rows save as the same E.164 value.
- [ ] `[M]` On a phone, the field opens the dial pad with `+` available; the number reads left to right in the Arabic form.
- [ ] `[M]` Sign-up with a registered and an unregistered number: identical response bodies.
- [ ] `[S]` A landline in the OTP field shows the "mobile only" message from the server code.
- [ ] `[S]` The `libphonenumber-js` chunk is absent from routes without a phone field.
- [ ] `[A]` A second primary phone for one person is refused by the server.

## Pitfalls

- **`type="number"`** → leading zero and `+` lost → `type="tel"`.
- **Deciding mobile vs landline in the browser with `/min`** → wrong answers → server with `/max`.
- **"Number already registered" on sign-up** → account enumeration → same response.
- **Formatting on every key** → caret jumps → format on blur.

## Related

`domains/egypt/phone-numbers.md` · `frontend/forms.md` · `frontend/rtl-i18n.md` · `backend/auth/otp.md` · `security/enumeration-attacks.md` · `security/personal-data.md`
