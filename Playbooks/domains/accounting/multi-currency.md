# Multi-currency accounting

- **Situation:** invoices or bills in USD, EUR or SAR while the books are in EGP, exchange rate per document, "سعر الصرف", functional currency, payment received at a different rate than the invoice, rounding differences after conversion.
- **Skip when:** every document, account and payment is in one currency.
- **Decision:** each tenant has one functional currency (default `EGP`); every document in another currency stores the rate used, its source and date at the moment it is issued, and every journal line keeps the transaction amount and currency beside the functional amount; balances in the books are in the functional currency, and differences between document rate and settlement rate are posted as realised FX gain or loss. The rate source, rate precision and rounding rule the owner stated or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Occasional foreign invoices, rate typed by the user, converted once |
| Standard | Foreign customers or suppliers, rate table, realised FX on payment, foreign bank accounts |
| Advanced | Many currencies, daily automatic rates, revaluation (`domains/accounting/fx-revaluation.md`), consolidation |

## Rules

### Minimum — always, never cut

- Amounts stay integers in each currency's own minor unit and exponent (`backend/data/money.md`); never add amounts of different currencies.
- A document stores `Currency`, `TotalMinor` (document currency), `Rate`, `RateSource`, `RateDate` and `FunctionalTotalMinor`; the rate is frozen at issue and never re-read from today's table.
- Rate stored as an exact decimal (`numeric(20,10)` or a scaled integer) meaning "functional units per 1 unit of document currency"; never a float, never inverted silently. The direction is in the column name (`RateToFunctional`).
- Conversion to functional minor units rounds once per line (half-up unless the owner says otherwise); the document's functional total is the sum of converted lines, so no rounding line is needed. Only when the owner's rule converts the document total instead, the difference against the sum of lines goes to the `Rounding` account as one explicit line (`domains/accounting/journal-entries.md`).
- Rate input validated at the edge: positive, within a sanity band against the previous rate for that pair (default ±20%), else 422 that a permitted role can override with an explicit confirmation (devaluations do move the rate more than that).

### Standard — adds

- `ExchangeRates (TenantId, FromCurrency, ToCurrency, RateDate date, Rate, Source)` unique per tenant, pair and date; the document default is the rate for its date in `Africa/Cairo`, editable by a permitted role before issue only.
- Journal lines carry `Currency`, `TxnAmountMinor`, `RateToFunctional` and functional `DebitMinor`/`CreditMinor`; the entry balances in functional currency. Foreign-currency balance per account = sum of `TxnAmountMinor` for lines in that currency.
- A bank or cash account has a fixed currency; lines in another currency on it → 422.
- Payment against a foreign invoice: the receivable is cleared at the invoice's functional amount for the share paid; the bank is debited at the payment's rate; the difference posts to the `FxGainLoss` mapping as realised.
- Partial payments clear a proportional functional amount; the last payment clears the remainder exactly, so the receivable reaches zero in both currencies.
- Reports show functional amounts; statements for a foreign customer show their currency.

### Advanced — adds

- Rates loaded daily by a job from the configured source (Central Bank of Egypt or the bank the owner uses), idempotent per date; a missing rate blocks issue with 422, never falls back silently to an old one beyond the stated age.
- Translation of a foreign subsidiary's books for consolidation uses closing rates for balance sheet and average rates for P&L, per the accountant's policy.

## Edge cases

| Case | Expected behaviour |
|---|---|
| USD 100.00 invoice at 48.75, paid at 49.10 | Receivable cleared 4,875.00 EGP; bank 4,910.00; 35.00 realised FX gain |
| Three USD lines converted separately sum to 0.01 EGP less than the converted total | Document total = sum of lines; no rounding line needed unless the owner uses total conversion, then one line of 0.01 |
| Payment in USD 60.00 then 40.00 on a USD 100.00 invoice | First clears 60% of the functional amount, rounded; the second clears exactly what is left |
| Invoice in KWD (3 decimals) to an EGP tenant | Exponent from the table; 1.250 KWD is 1250 minor units, converted with that exponent |
| Rate typed as 0.0205 (EGP→USD) instead of 48.75 | Fails the sanity band; 422 suggests the inverse |
| No rate for a Friday (weekend) or a bank holiday | Use the latest rate before the date within the stated age (default 3 days); older → 422 |
| Issued invoice, user changes the rate | 409: issued documents are immutable; credit note and reissue |
| Old rows: foreign invoices stored only with an EGP total | Migrated with `Currency = EGP` and a note; never back-filled with a guessed rate |
| Data at 100×: foreign-currency balances for 10k customers | Sum of `TxnAmountMinor` grouped by `(TenantId, PartyId, Currency)` on an index; or the per-period summary carries a currency column |
| Rate `"1e400"`, `"-48"` or 40 decimal places sent by a client, or a payment against another tenant's invoice | Rate parsed from a decimal string with at most 10 decimals and a positive bound → `400`; the invoice is looked up with the tenant filter → `404` |
| Twice / parallel: two cashiers record the same USD payment | Idempotency on the payment (`backend/reliability/idempotency.md`); one FX line, not two |

## Example — Standard, Bun + Hono + Drizzle

```ts
const RATE_SCALE = 10_000_000_000n

export function ToFunctional(TxnMinor: bigint, TxnExp: number, FunctionalExp: number, RateScaled: bigint): bigint {
  const Num = TxnMinor * RateScaled * 10n ** BigInt(FunctionalExp)
  const Den = RATE_SCALE * 10n ** BigInt(TxnExp)
  const Abs = Num < 0n ? -Num : Num
  const Rounded = (Abs * 2n + Den) / (2n * Den)
  return Num < 0n ? -Rounded : Rounded
}

export function RealisedFx(InvoiceFunctionalMinor: bigint, InvoiceTxnMinor: bigint, PaidTxnMinor: bigint, PaidFunctionalMinor: bigint, IsFinal: boolean, ClearedSoFar: bigint) {
  const Cleared = IsFinal ? InvoiceFunctionalMinor - ClearedSoFar : (InvoiceFunctionalMinor * PaidTxnMinor * 2n + InvoiceTxnMinor) / (2n * InvoiceTxnMinor)
  return { ClearedMinor: Cleared, GainMinor: PaidFunctionalMinor - Cleared }
}
```

`RateScaled` is the rate times 10^10, parsed from the decimal string at the edge with the same parser style as `ToMinor`. A positive `GainMinor` on a receivable is a gain; on a payable the sign flips.

## Verify

- [ ] `[M]` No float conversion on any FX path; `grep -rn "parseFloat\|\* Rate" src/` is empty on money code.
- [ ] `[M]` Changing today's rate leaves issued documents' functional totals unchanged.
- [ ] `[S]` The USD 100 at 48.75 paid at 49.10 case posts a 35.00 gain and the receivable is zero in both currencies.
- [ ] `[S]` Two partial payments clear the receivable exactly, with no leftover piaster.
- [ ] `[A]` The rate job run twice for one date stores one row per pair.

## Pitfalls

- **Converting at report time with today's rate** → past reports move every day → rate frozen on the document.
- **Rate direction ambiguous** → values off by a factor of ~2,400 → direction in the column name and a sanity band.
- **Clearing a receivable at the payment rate** → foreign balance zero but functional balance not → clear at the invoice rate, post the difference.

## Related

`backend/data/money.md` · `domains/accounting/fx-revaluation.md` · `domains/accounting/journal-entries.md` · `domains/accounting/accounts-receivable.md` · `domains/accounting/accounts-payable.md`
