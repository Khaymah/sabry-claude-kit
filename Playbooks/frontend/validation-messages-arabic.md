# Validation messages in Arabic

- **Situation:** the wording of form and import errors for Arabic users: "the error says `String must contain at least 3 character(s)`", Zod messages in English or in machine Arabic, "٣ حرف" instead of "٣ أحرف", the same rule worded differently on the client and the server, messages that blame the user, errors only in red, server errors shown raw.
- **Skip when:** the app has no Arabic users and no translation layer. Wiring errors to fields, focus and double submit: `frontend/forms.md`; announcing errors: `frontend/accessibility.md`; the server's error shape: `backend/api/error-format.md`.
- **Decision:** every message the user sees comes from one client catalog keyed by a stable code (`required`, `too_small`, `too_big`, `invalid_format`, ... plus business codes like `PHONE_TAKEN`) with numeric parameters, so client Zod issues and server `Details` produce the same sentence; counts use Arabic plural forms through `Intl.PluralRules("ar")`, numbers are formatted for the locale, and each message says what to enter, not only what is wrong. The catalog's codes follow the server's when the project has some; the project's i18n library and wording win. Never displaying library text or server internals, never a server `Message` in another language, and never echoing what the user typed stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One Arabic catalog, a global Zod error map, server codes mapped to the same messages |
| Standard | Plural forms, per-field hints, consistent timing (after blur or submit), import row errors from the same catalog |
| Advanced | Arabic and English catalogs with review, message keys checked in CI, copy tested with real users |

## Rules

### Minimum — always, never cut

- Install one error map on the client (`z.config({ customError })` in Zod 4, `z.setErrorMap` in Zod 3) that turns issues into catalog messages. Do not use `z.locales.ar()` for users: it produces text like "أصغر من اللازم: يفترض لـ string أن يكون >= 3 حرف".
- Server errors are mapped by `Details[].Code` and `Params` (`backend/api/error-format.md`) to the same catalog; `Message` from the server is a fallback only when the code is unknown and the text is in the page's language, and an unknown code also reports once to the tracker.
- Never show raw English, stack text, SQL, regex sources or the typed value inside a message ("القيمة 0101234 غير صحيحة" leaks and confuses).
- Each message says how to fix: "اكتب رقم موبايل من ١١ رقمًا يبدأ بـ 01", not "رقم غير صالح". Use neutral imperative ("اكتب"، "اختر") and never blame ("أخطأت").
- Errors are text with an icon next to the field, linked by `aria-describedby`, never colour alone (`frontend/accessibility.md`).

### Standard — adds

- Counts: Arabic has zero (0), one (1), two (2), few (3–10, 103–110 …), many (11–99, 111–199 …) and other (100–102, 200–202 …); pick the form with `new Intl.PluralRules("ar").select(N)`: "حرف واحد"، "حرفين"، "٣ أحرف"، "١١ حرفًا"، "١٠٠ حرف".
- Numbers in messages are formatted with the page locale (`Intl.NumberFormat("ar-EG")` gives `٣`; the project's digit choice in `frontend/rtl-i18n.md` wins); amounts are formatted from minor units (`FormatMoney`), never from a float.
- Empty text inputs arrive as `""`, so `required` is `too_small` with `Min: 1` on a string (or `invalid_type` with no input); show "هذا الحقل مطلوب", not "يجب ألا يقل عن حرف واحد".
- Format errors carry their own key from the schema (`z.string().regex(..., { error: "phone_format" })`) so the message can show an example; the generic "الصيغة غير صحيحة" is a last resort.
- Field names do not repeat inside the message when the label is right above it; in summaries (top-of-form list, import reports) prefix with the label: "رقم الموبايل: اكتب ١١ رقمًا".
- Timing: validate a field on blur the first time, then on change after it has an error; validate everything on submit. Never show "مطلوب" on fields the user has not reached yet.
- Import row errors use the same codes and catalog with the sheet row and column label (`frontend/import-export-ui.md`).
- Business conflicts (`409`) get specific copy that names the next step: `PHONE_TAKEN` → "الرقم مسجل لعميل آخر، ابحث عنه بدل إضافة عميل جديد".

### Advanced — adds

- Catalog keys are a TypeScript union generated from the server's code list; a missing Arabic or English key fails CI.
- Copy is reviewed by an Arabic editor once per release for consistency (one verb per action, Egyptian-neutral Modern Standard Arabic unless the owner chose dialect).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Name field with 2 characters, rule min 3 | "يجب ألا يقل عن ٣ أحرف" on the client; the server's `too_small` with `Min: 3` produces the same text |
| Limit of 11, 2, 1 and 100 in the same template | "١١ حرفًا"، "حرفين"، "حرف واحد"، "١٠٠ حرف" from plural rules, never "١١ حرف" |
| Server returns a code the client catalog does not know (newer API) | Shows the server's translated `Message` only if it is Arabic text (`backend/api/error-format.md` falls back to English for untranslated codes), else "القيمة غير مقبولة"; reported once with the code, never the value |
| Server `Message` contains HTML or a value the user typed | Never rendered as HTML; the client uses the code; the server playbook already forbids values in `Details` |
| `Details` for a field the form does not render (`Lines.3.Quantity` on a collapsed row) | Form-level summary "الصنف رقم ٤ — الكمية: الحد الأقصى ٥٠" with a button that expands and focuses the row |
| Data at 100×: invoice with 500 lines and 300 errors | Errors computed once per submit; the summary lists the first 20 with "و٢٨٠ خطأ آخر"; messages are looked up from a `Map`, not rebuilt per keystroke |
| Same error arrives from client and server for one field (Twice / parallel) | One message under the field: the server error replaces the client one with the same code; it clears when the user edits |
| Attacker submits a 100,000-character name bypassing the client | The server returns `400 VALIDATION_FAILED` with `too_big` and `Max`; the client shows "يجب ألا يزيد عن ١٠٠ حرف" without echoing the text |
| English UI user on the same form | The English catalog gives "Must be at least 3 characters" from the same code and params |
| Amount with three decimals in EGP | `invalid_format` key `money_decimals` → "اكتب المبلغ بحد أقصى رقمين بعد العلامة العشرية" |

## Example — Standard, Zod 4

```ts
import { z } from "zod"

type PluralForms = Record<"zero" | "one" | "two" | "few" | "many" | "other", string>
const Plural = new Intl.PluralRules("ar")
const Digits = new Intl.NumberFormat("ar-EG")

const Characters: PluralForms = { zero: "{n} حرف", one: "حرف واحد", two: "حرفين", few: "{n} أحرف", many: "{n} حرفًا", other: "{n} حرف" }
const Items: PluralForms = { zero: "{n} عنصر", one: "عنصر واحد", two: "عنصرين", few: "{n} عناصر", many: "{n} عنصرًا", other: "{n} عنصر" }

export const Count = (N: number, Forms: PluralForms) => Forms[Plural.select(N) as keyof PluralForms].replace("{n}", Digits.format(N))

const Formats: Record<string, string> = {
  email: "اكتب بريدًا إلكترونيًا صحيحًا مثل name@example.com",
  phone_format: "اكتب رقم موبايل من ١١ رقمًا يبدأ بـ 01",
  money_decimals: "اكتب المبلغ بحد أقصى رقمين بعد العلامة العشرية",
}

export type IssueInput = { Code: string; Origin?: string; Min?: number; Max?: number; Format?: string }

export function ArabicMessage({ Code, Origin, Min, Max, Format }: IssueInput) {
  const Unit = Origin === "array" ? Items : Characters
  if (Code === "required" || (Code === "too_small" && Origin === "string" && Min === 1)) return "هذا الحقل مطلوب"
  if (Code === "too_small" && Min !== undefined) return Origin === "number" ? `أقل قيمة مسموحة ${Digits.format(Min)}` : `يجب ألا يقل عن ${Count(Min, Unit)}`
  if (Code === "too_big" && Max !== undefined) return Origin === "number" ? `أقصى قيمة مسموحة ${Digits.format(Max)}` : `يجب ألا يزيد عن ${Count(Max, Unit)}`
  if (Code === "invalid_format") return Formats[Format ?? ""] ?? "الصيغة غير صحيحة"
  if (Code === "invalid_value") return "اختر قيمة من القائمة"
  if (Code === "invalid_type") return Origin === "number" ? "اكتب رقمًا" : "هذا الحقل مطلوب"
  return Formats[Code] ?? "القيمة غير مقبولة"
}

z.config({
  customError: (Issue) => {
    const Origin = "origin" in Issue ? String(Issue.origin) : Issue.code === "invalid_type" && Issue.expected !== "string" ? "number" : undefined
    if (Issue.code === "invalid_type" && Issue.input === undefined) return ArabicMessage({ Code: "required" })
    return ArabicMessage({
      Code: Issue.code ?? "custom",
      Origin,
      Min: Issue.code === "too_small" ? Number(Issue.minimum) : undefined,
      Max: Issue.code === "too_big" ? Number(Issue.maximum) : undefined,
      Format: Issue.code === "invalid_format" ? Issue.format : undefined,
    })
  },
})

export const DisplayMessage = (Message: string) => Formats[Message] ?? Message

export const FromServerDetail = (Detail: { Code: string; Params?: { Min?: number; Max?: number; Origin?: string } }) =>
  ArabicMessage({ Code: Detail.Code, Origin: Detail.Params?.Origin, Min: Detail.Params?.Min, Max: Detail.Params?.Max })
```

`z.config` runs once in a client module imported by the root layout, so server code keeps its own map. A schema's own `{ error: "phone_format" }` wins over `customError`; it reaches the form as the message text, and the field error component renders `DisplayMessage(Message)`, which turns such keys into catalog text. The two forms after "عن" are the genitive ("حرفين"، "عنصرين") because they follow a preposition. Other stacks: i18next and `next-intl` ICU `{count, plural, one {...} two {...} few {...} many {...} other {...}}` select the same Arabic categories; vee-validate uses the same Zod map.

## Verify

- [ ] `[M]` Submit an empty required field: "هذا الحقل مطلوب", no English anywhere.
- [ ] `[M]` Force a server `400` with `too_big` and `Max: 100`: the same text as the client rule.
- [ ] `[S]` Limits 1, 2, 3, 11 and 100 render "حرف واحد"، "حرفين"، "٣ أحرف"، "١١ حرفًا"، "١٠٠ حرف".
- [ ] `[S]` Tab through an untouched form: no errors until blur or submit.
- [ ] `[S]` An unknown server code shows the fallback and one tracker event without the value.
- [ ] `[A]` Removing an Arabic key fails the CI catalog check.

## Pitfalls

- **Zod's default or `z.locales.ar()` messages** → English or machine Arabic in front of users → one catalog map.
- **`${N} حرف` for every number** → wrong grammar for 2, 3–10 and 11–99 → plural rules.
- **Showing `Error.Message` from the server** → inconsistent copy and possible leaks → map by code.
- **Validating on every keystroke from the start** → "مطلوب" while the user is still typing → blur first.
- **Message containing the typed value** → leaks into screenshots and logs → codes and limits only.

## Related

`frontend/forms.md` · `frontend/accessibility.md` · `frontend/rtl-i18n.md` · `frontend/number-currency-inputs.md` · `backend/api/error-format.md` · `frontend/import-export-ui.md`
