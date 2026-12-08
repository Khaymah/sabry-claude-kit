# Number and currency inputs

- **Situation:** the reusable input components for amounts, prices, quantities, weights, percentages and discounts: "the cursor jumps while I type the price", pasting `١٬٢٥٠٫٥٠ ج.م`, "it saved 1998.99 instead of 1999", quantity steppers, "discount over 100%", live line totals on an invoice form, Kuwaiti dinar with three decimals.
- **Skip when:** a read-only display of numbers (format with `Intl`, `frontend/rtl-i18n.md`). Form wiring, Arabic-digit normalisation and server error mapping: `frontend/forms.md`; this file covers the input components and their parsing.
- **Decision:** every numeric field is a text input (`inputMode="decimal"` or `"numeric"`, `dir="ltr"`) whose form value is the normalised string; the shared schema turns it once into an integer of the right kind (minor units by the currency's exponent, a quantity in the unit's precision, basis points for percentages) with bounds from the contract; grouping separators are shown only when the field is not focused, so typing never moves the caret; totals computed in the browser are previews with `bigint`, and the server's figures replace them after save. The project's input components, bounds and precision table win over the defaults below; integer minor units and server-side recomputation stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Amount and quantity inputs with correct parsing and bounds |
| Standard | Currency-aware precision, blur formatting, paste cleanup, percentages, steppers, live previews |
| Advanced | Comma-decimal locales, unit conversion (kg/g), 500-line forms with live totals |

## Rules

### Minimum — always, never cut

- Never `type="number"` (drops Arabic digits, changes value on wheel, allows `1e5`); never `parseFloat`, `Number(x) * 100` or `toFixed` on money (`backend/data/money.md`).
- Parse with string arithmetic into `bigint`: split on `.`, check the decimal count against the currency's exponent (`EGP` 2, `KWD` 3, `JPY` 0) from the shared table, refuse more decimals than allowed (never round silently).
- Every field has bounds from the contract: money at most 15 integer digits, quantity `≥ 1` (or `> 0` for weights), percentage `0–100` unless the field allows markups. Out of range → field error, not clamping.
- The client sends inputs (lines, quantities, coupon code), never authoritative totals or unit prices it could edit; the server recomputes and the response is what the screen shows after save.
- Do not block keys in `onKeyDown`: it breaks paste, IME and Arabic digits. Accept the text, normalise, validate, show the error.

### Standard — adds

- Format on blur, unformat on focus: show `1,250.50` (with the page's numeral choice) when not focused, `1250.50` while editing; no as-you-type masks.
- Paste cleanup before normalising: strip the currency tokens (`EGP`, `LE`, `L.E.`, `ج.م`, `جنيه`, `£`) and spaces, then the Arabic-digit and separator rules of `frontend/forms.md`; show what was understood.
- The currency is an adornment outside the input (`<span>` at the logical end), with `aria-describedby` on the input naming the currency; never part of the value.
- Percentages: the user types `14` or `14.5`; the schema stores basis points (`1400`, `1450`) as integers; at most 2 decimals.
- Quantity steppers: `<button>`s with `aria-label` ("increase quantity"), functional updates (`SetValue((V) => V + 1)`), disabled at the bounds; the text field stays typeable.
- Units with decimals (kg to 3 decimals, metres to 2) take their precision from the product's unit row, not from a global rule.
- Negative values only where the field allows them (adjustments, credit notes) through an explicit sign; a stray `-` elsewhere is a field error.
- Live previews (line total, invoice total) use `bigint` and the same rounding rule the server uses; the label says "estimated" until saved.

### Advanced — adds

- Comma-decimal locales (`1.250,50`) read the separators from the tenant locale; never guess from the string.
- 500-line forms: totals recomputed per changed line and summed once in a `useMemo`, line components memoised; validation on blur and submit, not every keystroke.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Paste `١٬٢٥٠٫٥٠ ج.م` into an EGP price | Tokens stripped, digits mapped → `1250.50` → `125050` minor units |
| Type `12,50` | Not a grouping comma (only `,` before exactly 3 digits is removed), so `ParseMinor` returns `invalid` and the field says "use . for decimals"; never `1250` |
| `10.999` in an EGP field; `10.999` in a KWD field | EGP: error "at most 2 decimals"; KWD: `10999` minor units |
| 25-digit amount pasted | Error at the 15-digit limit; no `Number` overflow or exponent notation reaches the API |
| Discount `150%` or `-5%` | Field error with the allowed range; nothing clamped behind the user's back |
| Attacker edits the request to send `UnitPriceMinor: 1` or `TotalMinor: 0` | Server ignores client prices and totals, recomputes from the catalog; a price that changed since the form loaded → `409 PRICE_CHANGED` with the new figures |
| User edits the middle digit of `1,250.50` | Field shows `1250.50` while focused; the caret stays where the user put it |
| Quantity stepper clicked 10 times quickly | Functional updates: exactly +10; one save on submit, not one request per click |
| Screen reader focuses the price | Reads the value and "Egyptian pounds" from the described-by adornment |
| Data at 100×: 500-line invoice with live totals | Only the changed line recomputes; the total is one `bigint` reduce in a memo; typing stays under 50 ms per key on a mid phone |
| Twice / parallel: Save pressed twice on the invoice | One request (pending guard and idempotency key, `frontend/forms.md`); the shown totals come from the single server response |

## Example — Standard, React + react-hook-form

```ts
const CurrencyTokens = /(EGP|L\.E\.|LE|ج\.م\.?|جنيه|£|\s)/gi

export function ParseMinor(Raw: string, Exponent: number): { Ok: true; Value: bigint } | { Ok: false; Code: "invalid" | "too_many_decimals" | "too_big" } {
  const Clean = ArabicToAscii(Raw.replace(CurrencyTokens, ""))
  const Match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(Clean)
  if (!Match) return { Ok: false, Code: "invalid" }
  const [, Sign, Whole, Fraction = ""] = Match
  if (Whole.replace(/^0+(?=\d)/, "").length > 15) return { Ok: false, Code: "too_big" }
  if (Fraction.length > Exponent) return { Ok: false, Code: "too_many_decimals" }
  const Value = BigInt(Whole + Fraction.padEnd(Exponent, "0"))
  return { Ok: true, Value: Sign ? -Value : Value }
}

export const PercentToBps = (Raw: string) => ParseMinor(Raw, 2)
```

```tsx
"use client"

export function AmountInput({ Id, Label, Currency, Field, Exponent }: AmountInputProps) {
  const [Focused, SetFocused] = useState(false)
  const Parsed = ParseMinor(Field.value ?? "", Exponent)
  const Shown = !Focused && Parsed.Ok ? FormatPlain(Parsed.Value, Exponent) : Field.value ?? ""
  return (
    <div>
      <label htmlFor={Id}>{Label}</label>
      <div className="flex items-center gap-2">
        <input
          id={Id} type="text" inputMode="decimal" dir="ltr" autoComplete="off"
          aria-describedby={`${Id}-currency`} value={Shown}
          onFocus={() => SetFocused(true)}
          onBlur={() => { SetFocused(false); Field.onBlur() }}
          onChange={(Event) => Field.onChange(Event.target.value)}
          className="w-40 text-start"
        />
        <span id={`${Id}-currency`}>{CurrencyLabel(Currency)}</span>
      </div>
    </div>
  )
}
```

`ArabicToAscii` is the helper from `frontend/forms.md`. `FormatPlain` turns the `bigint` back into a grouped decimal string with the page's numeral choice (`FormatMoney` in `frontend/rtl-i18n.md` without the symbol). `PercentToBps` reuses the parser with exponent 2: `14.5` → `1450`; the schema adds the `0–10000` bound. The shared Zod schema calls `ParseMinor` in a `transform`, so the API receives integers (as strings when they can pass 2^53). Other stacks: Vue and Angular wrap the same parser in their input components; `react-number-format` is acceptable if configured to keep the raw string and never a float.

## Verify

- [ ] `[M]` `grep -rn 'type="number"\|parseFloat\|toFixed' src/components` finds nothing on amount or quantity inputs.
- [ ] `[M]` `19.99` is sent as `1999`; `10.999` EGP is a field error; `0.1 + 0.2` preview equals `0.30`.
- [ ] `[M]` Change `TotalMinor` in the request with devtools: the saved order has the server's total.
- [ ] `[S]` Paste `١٬٢٥٠٫٥٠ ج.م`: field shows `1250.50` and saves `125050`.
- [ ] `[S]` Edit a middle digit of a formatted amount: the caret does not jump.
- [ ] `[A]` A 500-line invoice keeps typing latency under 50 ms in the performance panel.

## Pitfalls

- **As-you-type grouping** → caret jumps, users type digits in the wrong place → format on blur.
- **`Math.round(parseFloat(x) * 100)`** → off-by-one piasters on some values → string parsing into `bigint`.
- **Trusting the client total** → edited requests buy at any price → server recomputes.
- **Key blocking** → paste and Arabic digits stop working → validate instead.

## Related

`frontend/forms.md` · `frontend/rtl-i18n.md` · `backend/data/money.md` · `frontend/optimistic-ui.md` · `security/payment-tampering.md`
