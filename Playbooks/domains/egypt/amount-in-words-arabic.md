# Arabic amount in words (التفقيط)

- **Situation:** "فقط ألف وخمسمائة جنيه وخمسون قرشا لا غير" on an invoice, receipt, cheque, contract or payment voucher; piasters, halalas or fils in words; "ثلاثة جنيهات" vs "ثلاث جنيهات", "مائتا جنيه" vs "مائتان جنيه"; amounts in SAR, AED or KWD; "التفقيط طالع غلط".
- **Skip when:** amounts are only shown as numbers. Template fields and where the text is placed: `backend/workflows/document-templates-merge.md`; PDF rendering: `backend/files/pdf-generation.md`.
- **Decision:** one tested pure function `AmountInWordsAr(AmountMinor: bigint, Currency)` turns integer minor units into Arabic words, using a currency table (unit names in singular, dual, plural and accusative, gender, minor-unit exponent) and the counted-noun rules (1–2 after the noun, 3–10 with the plural and reversed gender, 11–99 with the accusative singular, round hundreds and thousands with the genitive singular, dual construct before a noun); the words are generated once when the document is issued and stored in its snapshot. The frame ("فقط … لا غير"), spelling of مائة and currency names are defaults when the project has none; the owner's accountant's wording wins.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One currency, words on printed receipts or invoices |
| Standard | Contracts and vouchers, several currencies, stored snapshot, frame and suffix per document type |
| Advanced | English words alongside, cheque printing with fixed-width lines, per-tenant wording |

## Rules

### Minimum — always, never cut

- Input is integer minor units as `bigint` plus an ISO 4217 code (`backend/data/money.md`); never a float, never a formatted string. Major = `Amount / 10^Exponent`, minor = remainder; the exponent comes from the currency table (`EGP`, `SAR`, `AED` 2; `KWD` 3).
- Negative amounts and amounts of a trillion major units or more are refused (`AMOUNT_OUT_OF_RANGE`); a refund prints its positive amount with its own label. An unknown currency is `CURRENCY_NOT_SUPPORTED`, never a fallback to جنيه.
- Counted noun after the number (by the number's last two digits): 1 → "جنيه واحد", 2 → "جنيهان", 3–10 → plural with the number in the opposite gender ("ثلاثة جنيهات", "ثلاث هللات"), 11–99 → accusative singular ("خمسون جنيها", "إحدى عشرة هللة"), 0 or 1–2 after a hundred or thousand → genitive singular ("مائة جنيه", "ألف جنيه", "مائة وواحد جنيه").
- Construct forms before a noun: "مائتا جنيه", "مائتا ألف", "ألفا جنيه", "مليونا جنيه"; but "أحد عشر ألفا وخمسمائة" when more follows, and "أحد عشر ألف جنيه" when the noun follows directly.
- Feminine units (هللة) use the feminine numbers: "واحدة", "اثنتان", "إحدى عشرة", "اثنتا عشرة", "ثماني عشرة".
- The words are stored with the document when it is issued (`TotalInWords` in the snapshot); reprints never regenerate them with a newer function.

### Standard — adds

- The currency table is code reviewed data (singular, dual, plural, accusative, feminine flag, exponent); adding a currency adds a row and its tests, no branch in the function.
- Frame per document type: invoices and cheques "فقط … لا غير", contracts often "(… فقط لا غير)"; the frame is applied by the template, the function returns the bare words.
- Spelling: "مائة" by default (common on Egyptian commercial documents); "مئة" is a tenant setting applied as a whole-word replacement, never a second function.
- Commercial convention for units of 1 or 2 after hundreds or thousands: "ألف وواحد جنيه", "مائة واثنان جنيه". Classical Arabic prefers other forms; if the accountant wants them, change the rule with its tests.
- A currency suffix such as "مصري" or "سعودي" is template text ("جنيه مصري"), appended once to the major unit by the template, never stored in the table.
- Tests cover at least: 0, 1, 2, 3, 10, 11, 12, 21, 100, 103, 150, 200, 1,000, 1,200, 2,000, 11,000, 11,500, 100,000, 200,000, 1,000,000, 2,000,000, the maximum, and minor-only amounts, per currency.

### Advanced — adds

- English words (`AmountInWordsEn`) are a separate function with its own tests; bilingual documents print both from the same `AmountMinor`.
- Cheque printing wraps the words at word boundaries into the bank's fixed line widths and fills the rest with a line, so nothing can be added.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `150050` EGP | "ألف وخمسمائة جنيه وخمسون قرشا" |
| `0` EGP | "صفر جنيه" |
| `100` / `200` / `300` EGP | "جنيه واحد" / "جنيهان" / "ثلاثة جنيهات" |
| `20000` / `120000` / `20000000` EGP | "مائتا جنيه" / "ألف ومائتا جنيه" / "مائتا ألف جنيه" |
| `1100000` / `1150000` EGP | "أحد عشر ألف جنيه" / "أحد عشر ألفا وخمسمائة جنيه" |
| `25` EGP (piasters only) | "خمسة وعشرون قرشا"; no "صفر جنيه و" prefix |
| `1575` SAR | "خمسة عشر ريالا وخمس وسبعون هللة" (feminine numbers for halalas) |
| `1500` KWD (3-decimal currency) | "دينار واحد وخمسمائة فلس" |
| `-500` or `10^14` EGP, or currency `XXX` | `AMOUNT_OUT_OF_RANGE` / `CURRENCY_NOT_SUPPORTED`; nothing printed |
| Wording rule changed after invoices were issued | Issued invoices keep the stored words; only new documents use the new rule |
| Data at 100×: month-end run of 200,000 invoices | Pure in-memory function, about a microsecond per amount; generated in the issuing batch, not on every PDF render |
| Twice / parallel: the same invoice rendered by two workers | Both read the stored `TotalInWords`; identical output |

## Example — Standard, Bun

```ts
type TNoun = { One: string; Two: string; Plural: string; Accusative: string; Feminine?: boolean }

const Currencies: Record<string, { Exponent: number; Major: TNoun; Minor: TNoun }> = {
  EGP: { Exponent: 2, Major: { One: "جنيه", Two: "جنيهان", Plural: "جنيهات", Accusative: "جنيها" }, Minor: { One: "قرش", Two: "قرشان", Plural: "قروش", Accusative: "قرشا" } },
  SAR: { Exponent: 2, Major: { One: "ريال", Two: "ريالان", Plural: "ريالات", Accusative: "ريالا" }, Minor: { One: "هللة", Two: "هللتان", Plural: "هللات", Accusative: "هللة", Feminine: true } },
  AED: { Exponent: 2, Major: { One: "درهم", Two: "درهمان", Plural: "دراهم", Accusative: "درهما" }, Minor: { One: "فلس", Two: "فلسان", Plural: "فلوس", Accusative: "فلسا" } },
  KWD: { Exponent: 3, Major: { One: "دينار", Two: "ديناران", Plural: "دنانير", Accusative: "دينارا" }, Minor: { One: "فلس", Two: "فلسان", Plural: "فلوس", Accusative: "فلسا" } },
}
const Scales = [["ألف", "ألفا", "آلاف"], ["مليون", "مليونا", "ملايين"], ["مليار", "مليارا", "مليارات"]]
const UnitsM = ["", "واحد", "اثنان", "ثلاثة", "أربعة", "خمسة", "ستة", "سبعة", "ثمانية", "تسعة", "عشرة"]
const UnitsF = ["", "واحدة", "اثنتان", "ثلاث", "أربع", "خمس", "ست", "سبع", "ثماني", "تسع", "عشر"]
const Tens = ["", "", "عشرون", "ثلاثون", "أربعون", "خمسون", "ستون", "سبعون", "ثمانون", "تسعون"]
const Hundreds = ["", "مائة", "مائتان", "ثلاثمائة", "أربعمائة", "خمسمائة", "ستمائة", "سبعمائة", "ثمانمائة", "تسعمائة"]

function Below1000(N: number, Feminine: boolean) {
  const Units = Feminine ? UnitsF : UnitsM
  const T = N % 100
  const U = T % 10
  const Rest = T === 0 ? "" : T <= 10 ? Units[T] : T === 11 ? (Feminine ? "إحدى عشرة" : "أحد عشر")
    : T === 12 ? (Feminine ? "اثنتا عشرة" : "اثنا عشر") : T < 20 ? `${Units[U]} ${Feminine ? "عشرة" : "عشر"}`
    : U === 0 ? Tens[Math.floor(T / 10)] : `${U === 1 ? (Feminine ? "إحدى" : "واحد") : Units[U]} و${Tens[Math.floor(T / 10)]}`
  const Hundred = N >= 200 && N < 300 && T === 0 ? "مائتا" : Hundreds[Math.floor(N / 100)]
  return [Hundred, Rest].filter(Boolean).join(" و")
}

function NumberWords(N: bigint, Feminine: boolean) {
  const Groups: string[] = []
  let Rest = N
  for (let I = -1; Rest > 0n; I++) {
    const G = Number(Rest % 1000n)
    Rest /= 1000n
    if (G === 0) continue
    const Last = Groups.length === 0
    if (I < 0) { Groups.unshift(Below1000(G, Feminine)); continue }
    const [One, Construct, Plural] = Scales[I]
    const T = G % 100
    Groups.unshift(G === 1 ? One : G === 2 ? (Last ? Construct : `${One}ان`)
      : `${Below1000(G, false)} ${T >= 3 && T <= 10 ? Plural : T >= 11 && !Last ? Construct : One}`)
  }
  return Groups.join(" و")
}

function Counted(N: bigint, Noun: TNoun) {
  if (N === 1n) return `${Noun.One} ${Noun.Feminine ? "واحدة" : "واحد"}`
  if (N === 2n) return Noun.Two
  const T = Number(N % 100n)
  return `${NumberWords(N, Noun.Feminine === true)} ${T >= 3 && T <= 10 ? Noun.Plural : T >= 11 ? Noun.Accusative : Noun.One}`
}

export function AmountInWordsAr(AmountMinor: bigint, Currency: string) {
  const C = Currencies[Currency]
  if (!C) throw new AppError("CURRENCY_NOT_SUPPORTED", 400)
  const Factor = 10n ** BigInt(C.Exponent)
  if (AmountMinor < 0n || AmountMinor >= 10n ** 12n * Factor) throw new AppError("AMOUNT_OUT_OF_RANGE", 400)
  if (AmountMinor === 0n) return `صفر ${C.Major.One}`
  const Major = AmountMinor / Factor
  const Minor = AmountMinor % Factor
  return [Major > 0n ? Counted(Major, C.Major) : "", Minor > 0n ? Counted(Minor, C.Minor) : ""].filter(Boolean).join(" و")
}
```

`Below1000` always runs directly before a noun (the currency or a scale word), which is why `200` becomes the construct "مائتا". Checked under Bun 1.4 with 44 cases: every row of the table, "مليونان وخمسمائة ألف جنيه", "مائتان وأحد عشر جنيها", "ثماني عشرة هللة", "درهمان وخمسون فلسا", and the maximum `99999999999999` EGP ("تسعمائة وتسعة وتسعون مليارا … جنيها وتسعة وتسعون قرشا").

## Verify

- [ ] `[M]` The fixture list above passes; `150050n EGP` equals the string used in `document-templates-merge.md`.
- [ ] `[M]` No caller passes a `number` or a formatted string; types force `bigint`.
- [ ] `[S]` Reprinting an issued invoice after a function change shows the stored words.
- [ ] `[A]` Cheque lines never split a word and are filled to the end.

## Pitfalls

- **Converting `Number(Amount) / 100`** → `0.1 + 0.2` style errors in the piasters → bigint division.
- **One noun form for every number** → "ثلاثة جنيه", "خمسون جنيهات" on legal documents → the counted-noun rules.
- **Masculine numbers for halalas** → "ثلاثة هللات" → feminine flag per unit.

## Related

`backend/workflows/document-templates-merge.md` · `backend/data/money.md` · `backend/files/pdf-generation.md` · `domains/billing/vat-egypt.md` · `domains/mena/saudi-vat.md`
