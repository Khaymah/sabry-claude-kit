# Arabic SMS length and template budgets

- **Situation:** "الرسالة اتحسبت 3 رسايل", Arabic templates that cost two or three segments, a customer name that pushes the order SMS over the limit, one Arabic comma turning an English SMS into Unicode, Arabic-Indic digits or formatted amounts in the text, writing templates that stay inside one segment, the provider billing more segments than we counted.
- **Skip when:** sending, rate limits, OTP abuse, providers and the base counter: `domains/messaging/sms.md` (its `CountSegments` is the only segment counter), `integrations/sms-providers-egypt.md`, `security/sms-pumping-otp-fraud.md`. This file is how Arabic text is budgeted and fitted with that counter.
- **Decision:** every SMS template has a segment budget (default 1 for OTP and alerts, at most 3 for anything) checked when the template is saved by rendering it with each variable at its maximum length in Arabic (the worst case), and at send time the rendered text is cleaned (bidi marks removed, digits ASCII via `AsciiDigits`), counted with `CountSegments`, and only name-like variables may be shortened at a word boundary to fit; codes, amounts, links and dates are never cut, and a text that still does not fit is refused. Budgets and which variables may shrink are defaults when the project has none; the owner's cost rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any Arabic SMS: count with `CountSegments`, refuse over the cap |
| Standard | Templates edited by staff or tenants: worst-case budget at save, name fitting, cost preview |
| Advanced | High volume or several providers: reconcile our counts with provider-reported segments, per-template cost reports |

## Rules

### Minimum — always, never cut

- Count with `CountSegments` from `domains/messaging/sms.md`; no second counter. Arabic forces UCS-2: 70 UTF-16 units in one segment, 67 per segment when split (UCS-2 thresholds: 70, 134, 201).
- Count the exact text that will be sent, after variables are rendered and the text is cleaned; never estimate from the template.
- Clean before counting and sending: remove bidi marks (U+200E, U+200F, U+061C and the embedding and isolate controls) and map digits to ASCII with `AsciiDigits` (`frontend/arabic-latin-numerals.md`). `Intl` amounts carry marks: `ar-EG` formats 1,234.50 EGP as 15 units, two of them invisible marks.
- Codes, amounts, order numbers, dates and links are never truncated; if the text does not fit with them, the send is refused `422 SMS_TOO_LONG` (the code of `sms.md`) and logged without the text.
- Variables are length-capped at the edge (`sms.md`: each at most 100 characters) before any fitting runs.

### Standard — adds

- Template save: render with every variable at its declared maximum filled with an Arabic letter (Arabic forces UCS-2, so it is the worst case even for an English template) and refuse when the result exceeds the template's `MaxSegments` → `400 VALIDATION_FAILED` with `Details: [{ Field: "Body", Code: "too_many_segments", Params: { Max, Worst } }]`.
- Variables declare `Shrinkable` (customer and product names, branch names). At send, if the text exceeds the budget, the first shrinkable variable is cut at the last whole word that fits (`FitVariable`); never mid-word, never splitting a surrogate pair.
- Cost-aware writing: one Arabic letter, an Arabic comma `،`, an Arabic question mark `؟` or a curly quote makes a Latin text UCS-2 and cuts its capacity from 160 to 70; English templates use ASCII punctuation, checked at save (show the encoding next to the editor).
- Diacritics and tatweel cost one unit each and add nothing for the reader: templates are saved without them (`مُحَمَّد` is 8 units, `محمد` 4); user-supplied names keep what the user typed.
- Links use a short domain we own; tracking query strings are not appended in SMS.
- The editor shows the live count (`CountSegments` of a sample render) and the worst case.

### Advanced — adds

- Store our `Segments` per send and the provider's reported segments from the delivery report; a difference alerts and is reconciled monthly (`integrations/sms-providers-egypt.md`). Some providers count multipart boundaries differently around emoji; the provider's count is what is billed.
- Per-template monthly cost report: sends × segments × price row of the period.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Arabic text of 70, 71, 134, 135, 201, 202 units | 1, 2, 2, 3, 3, 4 segments |
| 100-character English text plus one `ب` | UCS-2, 2 segments |
| `Hello، world` (Arabic comma) | UCS-2; template editor warns before save |
| `كود التحقق ١٢٣٤٥٦` vs `كود التحقق 123456` | Same segment count; the sent text uses ASCII digits so phones autofill the code |
| Arabic text of 69 units plus one emoji | Emoji is 2 UTF-16 units → 71 → 2 segments |
| Template `مرحبا {{Name}}، طلبك رقم {{Order}} في الطريق` with `Name` max 40, budget 1 | Worst case over 70 → `400 VALIDATION_FAILED` `too_many_segments` at save; with `Name` max 30 it saves |
| Name `عبد الرحمن محمد عبد العزيز السيد الشرقاوي` in that 1-segment template, `Order` `123456` | Cut to `عبد الرحمن محمد عبد العزيز السيد` (with a 12-digit order: `عبد الرحمن محمد عبد العزيز`); the rendered text is 1 segment |
| OTP template where the code alone would push it over | `422 SMS_TOO_LONG`; the code is never shortened |
| Tenant pastes a 1 MB template body | `400 VALIDATION_FAILED` on the body cap (default 1,000 characters) before rendering |
| Data at 100×: 200,000 campaign SMS | Counting is pure CPU per text (microseconds); fitting runs at most `log2(length)` renders per text; counts are stored on the send rows, never recomputed for reports |
| Twice / parallel: the same send retried | Dedupe key of `sms.md`; segments counted once on the stored row |

## Example — Standard, Bun

```ts
import { CountSegments } from "@app/messaging/Sms"
import { AsciiDigits } from "@app/contracts/Digits"

export function WorstCaseSegments(Body: string, MaxLengths: Record<string, number>) {
  const Rendered = Body.replace(/\{\{(\w+)\}\}/g, (_, Name: string) => "ب".repeat(MaxLengths[Name] ?? 100))
  return CountSegments(AsciiDigits(Rendered)).Segments
}

export function FitVariable(Render: (Value: string) => string, Value: string, MaxSegments: number) {
  const Points = Array.from(Value)
  const Fits = (N: number) => CountSegments(AsciiDigits(Render(Points.slice(0, N).join("")))).Segments <= MaxSegments
  if (Fits(Points.length)) return Value
  let Low = 0
  let High = Points.length
  while (Low < High) {
    const Mid = Math.ceil((Low + High) / 2)
    if (Fits(Mid)) Low = Mid
    else High = Mid - 1
  }
  if (!Fits(Low)) return null
  const Cut = Points.slice(0, Low).join("")
  const Space = Cut.lastIndexOf(" ")
  return (Space > 0 ? Cut.slice(0, Space) : Cut).trim()
}
```

`AsciiDigits` maps the digits and removes U+200E, U+200F, U+061C and the embedding, override and isolate controls, so it is the whole cleaning step. A `null` from `FitVariable` means even an empty value does not fit → `422 SMS_TOO_LONG`. Checked under Bun 1.4 with `sms.md`'s `CountSegments`: every row of the table above (segment thresholds, Arabic comma, digits, emoji, the 1-segment budget refused with `Name` max 40 and accepted with max 30 (`Order` max 12), the name fitted to 32 characters with a 6-digit order and 26 with a 12-digit one, a pair of emoji that cannot fit returning an empty name, a template too long for any value returning `null`).

## Verify

- [ ] `[M]` One segment counter in the codebase (`grep -rn "Segments" src/` shows only `CountSegments` and its callers).
- [ ] `[M]` The sent text contains no bidi marks and no Arabic-Indic digits.
- [ ] `[S]` Saving a template whose worst case exceeds its budget fails with `too_many_segments`.
- [ ] `[S]` A codes-only overflow returns `422 SMS_TOO_LONG`; a long name is shortened at a word boundary.
- [ ] `[A]` Our segment counts match the provider's delivery reports for a month, or each difference is explained.

## Pitfalls

- **Budgeting English templates at 160** → a customer's Arabic name makes it 70 → worst case with an Arabic letter.
- **`ar-EG` formatted amounts pasted into SMS** → invisible marks cost units and break autofill → clean first.
- **Truncating at a character count** → half a word, or half an emoji that the phone shows as a box → word boundary on code points.

## Related

`domains/messaging/sms.md` · `integrations/sms-providers-egypt.md` · `frontend/arabic-latin-numerals.md` · `backend/auth/otp.md` · `security/sms-pumping-otp-fraud.md`
