# Arabic-Indic and Latin digits

- **Situation:** "the client wants English numbers in the Arabic interface", `١٢٣` in one table and `123` in the next, search by order number or phone fails when typed in Arabic digits, the same phone registered twice (`٠١٠…` and `010…`), "the OTP field rejects my code", `Number("١٢٣")` is `NaN`, copied amounts that paste with invisible characters, an Excel export full of text that should be numbers, Persian `۱۲۳` from some keyboards.
- **Skip when:** an English-only interface with no Arabic input. Amount and quantity input components: `frontend/number-currency-inputs.md`; phone parsing: `frontend/phone-input.md` and `domains/egypt/phone-numbers.md`; name folding for search: `domains/egypt/arabic-text-search.md`.
- **Decision:** one digit policy per tenant, a boolean `LatinDigits` in the tenant's settings, decides how quantities, money, dates and percentages are displayed, always through `Intl` with an explicit tag (`ar-EG` for Arabic-Indic, `ar-EG-u-nu-latn` for Latin, never bare `ar`); identifiers a person types back or compares with paper (order and invoice numbers, SKUs, barcodes, phones, OTPs, national ids, IBANs) always display in ASCII digits; every text the server stores, matches or compares is ASCII after `AsciiDigits` runs on the client and again on the server. The owner's policy wins; ASCII storage and server-side normalisation are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Arabic UI with any typed number, code or phone |
| Standard | Tenant choice of digits, exports, search by identifiers, printed documents |
| Advanced | Several Arabic markets, Persian or Urdu keyboards, partner APIs receiving our data |

## Rules

### Minimum — always, never cut

- Stored and transmitted values are ASCII digits only: the API never accepts or sends `١٢٣` in an id, amount, phone or date (`backend/api/locale-content-negotiation.md`). Arabic-Indic digits are a display choice, never data.
- Normalise on the server too, before validation, uniqueness checks and lookups: a client-only normalisation lets a script register `٠١٠…` next to `010…`.
- Validate after normalising, with ASCII classes (`[0-9]`); `\p{Nd}` matches Arabic-Indic digits and lets them through un-normalised, `\d` rejects them before normalising.
- Never `Number()` or `parseInt()` a raw input: both return `NaN` for `١٢٣`. Normalise first.
- Never `toLocaleString()` or `Intl.NumberFormat()` without a tag: the result follows the device language, so two users see different digits. Bare `ar` gives Latin digits in current ICU while `ar-EG` gives Arabic-Indic; always pass the full tag.

### Standard — adds

- `AsciiDigits` maps Arabic-Indic `٠-٩` (U+0660), Persian `۰-۹` (U+06F0) and full-width `０-９` (U+FF10) to ASCII and strips bidi marks (U+200E, U+200F, U+061C, U+202A–U+202E, U+2066–U+2069). It runs on every identifier and search input (order number, SKU, phone, OTP, national id, coupon code, invoice search) at submit and on paste. Amounts go through the amount input (`frontend/number-currency-inputs.md`): currency tokens stripped, `AsciiDigits` for marks and digits, then `ArabicToAscii` (`frontend/forms.md`) for `٫` and `٬`.
- One formatter function per kind (`FormatCount`, `FormatMoney`, `FormatDate`) reads the tenant's `LatinDigits` once and caches one `Intl` object per tag; no component builds its own `Intl` object.
- Identifiers render inside `<bdi dir="ltr">` with ASCII digits whatever the policy, so `INV-2026-0012` reads the same on screen, on the printed invoice and in the SMS.
- Tables use `font-variant-numeric: tabular-nums` (`tabular-nums` in Tailwind) so columns of amounts align in both digit sets; check the Arabic font has tabular Arabic-Indic digits (`frontend/arabic-typography-fonts.md`).
- Copy buttons copy the raw value (`125050` → `1250.50`, `INV-2026-0012`), never the formatted text with RLM marks and Arabic separators.
- Exports (CSV, Excel) write raw numbers and ISO dates with Latin digits; formatting is Excel's job (`frontend/import-export-ui.md`). Imports run `AsciiDigits` and `ArabicToAscii` per cell.
- OTP and code inputs: `inputMode="numeric"`, `autoComplete="one-time-code"`, `dir="ltr"`; the SMS text carries ASCII digits so the platform's autofill recognises the code.
- Sorting and comparing use the numeric value or the ASCII string, never the formatted text (`"١٠" < "٢"` as strings).

### Advanced — adds

- Several markets: the policy is per tenant and per document type (screen Arabic-Indic, invoice Latin when the tax authority's samples use Latin; confirm with the owner's accountant).
- Outgoing partner payloads and webhooks are checked in a contract test for any character outside ASCII digits in numeric fields.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Search box gets `٢٠٢٦-٠٠١٢` for an order number | `AsciiDigits` → `2026-0012`; exact lookup on the unique index finds the order |
| Attacker registers `٠١٠١٢٣٤٥٦٧٨` after `01012345678` exists, calling the API directly | Server normalises to `+201012345678` before the unique check → `409` (no detail about the other account); one account |
| Validator `/^\p{Nd}{6}$/u` on the OTP | Arabic digits pass validation un-normalised and the hash compare fails; replaced by `AsciiDigits` then `/^[0-9]{6}$/` |
| User pastes `‏١٬٢٣٤٫٥٠ ج.م.‏` copied from our own screen into an amount field | The amount input strips the currency token, `AsciiDigits` removes the RLM marks, `ArabicToAscii` maps the separators → `1234.50` → `123450` minor units |
| Tenant switches `LatinDigits` on | Next render of every screen, PDF and message uses `ar-EG-u-nu-latn`; stored data unchanged; cached server-rendered pages keyed by the setting are revalidated |
| Persian keyboard user types `۱۲۳` in a quantity | Normalised to `123`; accepted |
| Excel export opened by an accountant | Numbers are numbers (sum works), dates are dates; no Arabic-Indic text cells |
| Old rows saved before normalisation contain `٠١٠…` | A one-off migration normalises them and reports collisions for manual merge (`backend/data/record-merge-dedup.md`); until then lookups also try the normalised form |
| Data at 100×: 50,000 formatted cells in a report | One cached `Intl.NumberFormat` per tag; `AsciiDigits` is a single regex pass per input, never per render |
| Twice / parallel: same identifier submitted twice in Arabic and Latin digits within a second | Both normalise to the same value; the unique index or idempotency key keeps one row |

## Example — Standard, TypeScript shared helpers

```ts
const DigitBlocks = [0x0660, 0x06f0, 0xff10] as const
const BidiMarks = /[‎‏؜‪-‮⁦-⁩]/g

export function AsciiDigits(Value: string) {
  return Value.replace(BidiMarks, "").replace(/[٠-٩۰-۹０-９]/g, (D) => {
    const Code = D.charCodeAt(0)
    const Base = DigitBlocks.find((B) => Code >= B && Code <= B + 9)!
    return String(Code - Base)
  })
}

export const IntlTag = (Locale: "ar" | "en", LatinDigits: boolean) => (Locale === "ar" ? (LatinDigits ? "ar-EG-u-nu-latn" : "ar-EG") : "en-EG")

const Formatters = new Map<string, Intl.NumberFormat>()
export function FormatCount(Value: number, Locale: "ar" | "en", LatinDigits: boolean) {
  const Tag = IntlTag(Locale, LatinDigits)
  let F = Formatters.get(Tag)
  if (!F) Formatters.set(Tag, (F = new Intl.NumberFormat(Tag)))
  return F.format(Value)
}

export const OrderNumberSearch = z.string().max(40).transform(AsciiDigits).pipe(z.string().regex(/^[A-Z0-9-]{1,40}$/i))
```

`AsciiDigits` lives in the contracts package so the form schema and the API route run the same code. Checked with Node 22 and Bun 1.4: `AsciiDigits("٠١٠١٢٣٤٥٦٧٨")` is `01012345678`, `AsciiDigits("INV-٢٠٢٦-٠٠١")` is `INV-2026-001`; `ar-EG` formats `1234567` as `١٬٢٣٤٬٥٦٧`, `ar-EG-u-nu-latn` and bare `ar` as `1,234,567`; `Number("١٢٣")` and `parseInt("١٢٣")` are `NaN`; `/\p{Nd}/u` matches `١`; NFKC maps full-width digits but not Arabic-Indic ones, so `normalize("NFKC")` is not a substitute. `ar-EG` output contains U+200F and U+061C marks, which is why copied values need the strip. Other stacks: the same mapping in the backend (`domains/egypt/phone-numbers.md` runs it before `libphonenumber-js`).

## Verify

- [ ] `[M]` `curl` the API with `"Phone": "٠١٠١٢٣٤٥٦٧٨"`: stored as `+201012345678`; a second sign-up with the Latin form gets `409`.
- [ ] `[M]` `grep -rn "toLocaleString()\|NumberFormat()" src` finds no call without a tag.
- [ ] `[S]` Toggle `LatinDigits`: tables, charts, dates and PDFs switch together; order numbers stay ASCII in both.
- [ ] `[S]` Search `٢٠٢٦-٠٠١٢` finds order `2026-0012`.
- [ ] `[S]` An exported CSV sums correctly in Excel.
- [ ] `[A]` The partner contract test finds no non-ASCII digit in numeric fields.

## Pitfalls

- **Normalising only in the browser** → duplicates and failed lookups from API calls → server too.
- **`ArabicToAscii` on search text** → removes spaces and commas inside words → `AsciiDigits` for text and identifiers.
- **Bare `ar` tag** → Latin digits on one device, Arabic on another after an ICU update → explicit tag.
- **Localising identifiers** → users cannot match the screen to the printed label or type it back → ASCII ids.

## Related

`frontend/rtl-i18n.md` · `frontend/forms.md` · `frontend/number-currency-inputs.md` · `frontend/phone-input.md` · `domains/egypt/phone-numbers.md` · `backend/api/locale-content-negotiation.md` · `frontend/validation-messages-arabic.md`
