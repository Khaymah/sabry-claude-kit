# Arabic PDFs and printouts: bidi and glyph traps

- **Situation:** an Arabic invoice, statement or receipt that renders but reads wrong: a negative balance printed as "150.00-", a phone "+20 101…" shown as "5678 234 101 20+", Arabic letters disconnected in a filled PDF form, boxes instead of letters for ک or an emoji in a customer name, printing onto a pre-printed form or cheque, a test that cannot find Arabic text in the generated PDF, "الارقام بتتقلب في الفاتورة".
- **Skip when:** the renderer, job, storage and security rules: `backend/files/pdf-generation.md` (Chromium, embedded fonts, network blocked, frozen issued documents); browser printing: `frontend/print-pages-web.md`; thermal receipts: `domains/restaurants/receipts.md`; font choice and sizes: `frontend/arabic-typography-fonts.md`. This file is the Arabic correctness layer on top of them.
- **Decision:** every value that is not Arabic prose (amounts with a sign, phones, codes, dates, Latin names, IBANs) is inserted through one helper that isolates it (`<bdi dir="ltr">` in HTML, `U+2066 … U+2069` in plain text) and numbers are formatted only by `Intl` with an explicit tag; Arabic is never written into a PDF by a library that does not shape it (AcroForm filling, `pdf-lib` text, `pdfkit`) — such documents are rendered as HTML instead; and each template has a golden test that checks the visual order of its isolated values in the PDF text. The helper names and test tool are defaults when the project has none; the isolation and shaping rules are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any Arabic PDF or printout with numbers, phones or codes |
| Standard | Customer documents (invoices, statements, contracts), negative amounts, mixed Arabic and Latin names, golden tests |
| Advanced | Pre-printed forms and cheques, several fonts and scripts, archival or signed PDFs |

## Rules

### Minimum — always, never cut

- One helper `Ltr(Value)` returns the escaped value wrapped in `<bdi dir="ltr">`; templates never place a raw phone, code, signed amount, IBAN or Latin string inside Arabic text.
- Amounts go through the formatter of `frontend/arabic-latin-numerals.md` (`ar-EG` or `ar-EG-u-nu-latn`, never bare `ar`, never `toLocaleString()` without a tag). Its output already carries the right direction marks: `ar-EG` puts U+061C before the minus, the Latin-digit tag puts U+200E; do not strip them from rendered documents (strip only when copying values, as that file says).
- A hand-built signed number (`"-" + Value`) is always isolated; without isolation Chromium places the minus on the right ("150.00-").
- Arabic text in a PDF comes only from a shaping renderer (Chromium HTML). Filling AcroForm fields, `drawText` in `pdf-lib`, `jsPDF` or `pdfkit` without a shaping step produce disconnected, reversed letters; regenerate those documents from HTML.
- User data is HTML-escaped before it enters the helper; the helper never accepts raw HTML.

### Standard — adds

- Fonts: one Arabic family plus a Latin fallback plus, when names may contain them, an emoji or symbol face, all local files; Persian and Urdu letters (`ک`, `گ`, `پ`, `ی`) must be in the Arabic font's coverage, checked once with the font's character map. The stored name is never folded to dodge a missing glyph.
- Tables in `dir="rtl"` put the first column on the right; amount columns are right-aligned with `tabular-nums`, and the total row sits under the amounts.
- Dates in Arabic sentences are formatted by `Intl` (`ar-EG`, `dateStyle`) or isolated ISO dates; never `DD/MM/YYYY` strings concatenated into Arabic text.
- Golden test per template: render fixed data, run `pdftotext -raw`, and assert the visual-order tokens (`-150.00`, `+20 101 234 5678`, `INV-2026-0012`) are present and their reversed forms (`150.00-`, `5678 234 101 20+`) absent. `pdftotext` returns Arabic words in visual (reversed) order, so assert Arabic content through LTR tokens or after reversing, never by matching logical Arabic strings directly.
- A screenshot of each template at A4 is reviewed when the template changes (`quality/testability/visual-regression.md`).

### Advanced — adds

- Pre-printed forms and cheques: an HTML overlay positioned in `mm` with `@page { size: …; margin: 0 }`, a printer calibration offset per tenant (`OffsetXmm`, `OffsetYmm`), and a test print on plain paper before the first real form.
- PDF/A or signed PDFs embed every font fully (no system fallback at view time).

## Edge cases

| Case | Expected behaviour |
|---|---|
| `الرصيد: -150.00 ج.م` with the number not isolated | Chromium draws the minus to the right of the digits (measured: minus x = 713, digits 669–705) → refused in review; `Ltr("-150.00")` draws it on the left |
| `-150` through `ar-EG` currency format | `؜-١٥٠٫٠٠ ج.م.‏`: minus on the right of the Arabic-Indic digits, which is the Arabic reading order; correct as produced |
| `-150` through `ar-EG-u-nu-latn` | `‎-150.00 ج.م.‏`: the LRM keeps the minus on the left of Latin digits |
| Phone `+20 101 234 5678` inside an Arabic sentence, not isolated | Displays `5678 234 101 20+`; isolated it displays `+20 101 234 5678` |
| Customer name `مهندس Ahmed (VIP)` | Isolated per value; brackets pair correctly; no character dropped |
| Name with `ک` and an emoji, font lacks both | Fallback fonts declared locally render them; a missing glyph fails the golden test instead of printing boxes |
| Government form filled with `pdf-lib` AcroForm fields | Arabic disconnected and reversed → the form is rebuilt as an HTML overlay |
| Customer name `<img src=http://169.254.169.254/>` | Escaped before the helper; printed as text; the renderer's network block stays in force |
| Statement of another tenant requested for printing | `404` from the document route before any rendering (`backend/files/pdf-generation.md`) |
| Data at 100×: a 300-page Arabic statement | Same helper per value, rendered in sections; the golden test runs on a 3-page fixture, not the whole document |
| Twice / parallel: two workers render the same template version for one invoice | Same input, same output bytes; the stored-document unique key of `pdf-generation.md` keeps one file |

## Example — Standard, Bun

```ts
const Escape = (V: string) => V.replace(/[&<>"']/g, (C) => `&#${C.charCodeAt(0)};`)

export const Ltr = (Value: string) => `<bdi dir="ltr">${Escape(Value)}</bdi>`

export const LtrPlain = (Value: string) => `\u2066${Value.replace(/[\u2066-\u2069\u202A-\u202E]/g, "")}\u2069`

export async function AssertVisualTokens(PdfPath: string, Present: string[], Absent: string[]) {
  const Text = await Bun.$`pdftotext -raw ${PdfPath} -`.text()
  const Missing = Present.filter((T) => !Text.includes(T))
  const Wrong = Absent.filter((T) => Text.includes(T))
  if (Missing.length || Wrong.length) throw new Error(`PDF bidi check failed: missing ${Missing.join(", ")}; reversed ${Wrong.join(", ")}`)
}
```

`LtrPlain` is for plain-text places that render bidi (PDF metadata, SMS, push titles); it removes embedded isolate and override characters first so user input cannot break out. Verified with Chrome (headless, Linux) on 2026-12-03: raw `-150.00` and `+20 101 234 5678` in an RTL paragraph render reversed (positions measured with `Range.getBoundingClientRect`), while `<bdi>`, `<bdi dir="ltr">` and U+2066/U+2069 render them correctly; `pdftotext -raw` (poppler 24.02) of the same PDF shows `150.00-` and `5678 234 101 20+` for the raw lines and `-150.00`, `+20 101 234 5678` for the isolated ones, which is what `AssertVisualTokens` relies on.

## Verify

- [ ] `[M]` `grep -rn '"-" *+\|toLocaleString()' templates/` finds no hand-built signed number or untagged formatting.
- [ ] `[M]` No Arabic string reaches `pdf-lib`, `jsPDF` or `pdfkit` text APIs.
- [ ] `[S]` Every template's golden test passes `AssertVisualTokens` with a negative amount, a phone and a Latin name in the fixture.
- [ ] `[A]` A calibration print of the cheque layout lines up within 1 mm.

## Pitfalls

- **Wrapping only the whole line in `dir="ltr"`** → the Arabic words reorder → isolate each value.
- **Stripping direction marks from `Intl` output in documents** → minus jumps sides → keep them; strip only on copy.
- **Asserting logical Arabic text in `pdftotext` output** → tests fail or pass by accident → visual-order LTR tokens.

## Related

`backend/files/pdf-generation.md` · `frontend/arabic-latin-numerals.md` · `frontend/arabic-typography-fonts.md` · `frontend/print-pages-web.md` · `domains/restaurants/receipts.md` · `domains/egypt/amount-in-words-arabic.md`
