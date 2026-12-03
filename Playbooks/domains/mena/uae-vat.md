# UAE VAT

- **Situation:** selling in the UAE: 5% VAT, the supplier's 15-digit TRN on invoices, tax invoice vs simplified tax invoice, VAT-inclusive prices, invoices in USD with VAT in AED, reverse charge on imports, designated zones, tax credit notes, the coming UAE e-invoicing through an accredited service provider, "الفاتورة الضريبية في الامارات".
- **Skip when:** the seller is not registered with the Federal Tax Authority (store zero tax and the reason). Egyptian VAT: `domains/billing/vat-egypt.md`; Saudi VAT: `domains/mena/saudi-vat.md`.
- **Decision:** UAE VAT runs on the shared VAT engine: integer fils, per-line basis-point rates from dated country-coded `TaxRates` rows confirmed by the accountant, one rounding step per line, immutable issued invoices corrected only by tax credit notes; each line carries a treatment (`Standard`, `ZeroRated`, `Exempt`, `OutOfScope`, `ReverseCharge`) and the invoice its type (full or simplified) decided at issue; e-invoicing, when the tenant's phase starts, goes through the tenant's accredited service provider with the same idempotent submission lifecycle as the Egyptian ETA flow. Rates, thresholds and dates are dated rows; the accountant's rules win over every default here. This is engineering guidance, not tax advice.

## Levels

| Level | Pick when |
|---|---|
| Minimum | B2C sales in the UAE at one rate |
| Standard | B2B tax invoices, inclusive prices, zero-rated and exempt lines, foreign currency, credit notes |
| Advanced | Reverse charge, designated zones, several emirates' branches under one TRN, e-invoicing through an ASP |

## Rules

### Minimum — always, never cut

- Amounts are integer fils (`AED`, exponent 2); compute with `VatExclusive` / `VatInclusive` from `domains/billing/vat-egypt.md` and the rate from `TaxRates` (`AE_STD`, `AE_ZERO`, …); no second VAT function and no `0.05` literal.
- Each line stores `NetMinor`, `VatRateBps`, `VatMinor`, `GrossMinor`, `Treatment` and a reason when the treatment is not `Standard`; the invoice stores sums with a `CHECK`.
- The supplier TRN (and a registered buyer's TRN on B2B invoices) is 15 digits after `AsciiDigits` and removing spaces → otherwise `400 VALIDATION_FAILED` with `Code: "trn_invalid"`. No check digit is published that we found; do not invent one.
- Issued invoices are immutable; corrections are tax credit notes referencing the original invoice.
- Every read and write filters by `TenantId`; another tenant's id → `404`.

### Standard — adds

- Invoice type at issue: a full tax invoice for registered buyers; a simplified tax invoice where the rules allow it (consumer buyers, or amounts at or under the threshold row, AED 10,000 at the time of writing). Stored and never changed after issue.
- Foreign-currency invoices keep document-currency lines and store the VAT also in AED with the exchange rate and its date (`domains/accounting/multi-currency.md`).
- The tax point (date of supply) is stored as a local `Asia/Dubai` date; the issue deadline after supply is a dated settings row (14 days at the time of writing) and drafts approaching it alert finance.
- Inclusive pricing uses `VatInclusive` per line and records `PricesIncludeVat`.
- Numbering is gapless per tenant and series (`backend/data/ids-and-numbers.md`), taken last in the issuing transaction.

### Advanced — adds

- Reverse charge lines carry rate 0 on the invoice and a reverse-charge note; the buyer's self-assessment is the buyer's ledger entry, never ours. Which supplies qualify is an accountant-maintained rule table with dates.
- Designated-zone supplies and other special treatments are rule rows keyed by the seller's and buyer's locations, confirmed by the accountant; never inferred from an address string.
- E-invoicing (from the tenant's phase date): the issued invoice is serialised once from stored data, sent through the tenant's accredited service provider by an outbox job (`backend/reliability/background-jobs.md`), with the provider's reference, status and raw response stored; timeouts are resolved by a lookup, never a blind resend (the pattern of `domains/accounting/e-invoice-egypt.md`). Whether B2C is in scope, and from when, is a dated settings row confirmed with the accountant.

## Facts to confirm (dated, 2026-12)

| Fact | Value used | Source status |
|---|---|---|
| Standard rate | 5% from 2018-01-01 | Widely published; confirm before seeding |
| TRN | 15 digits | FTA material; confirm with the accountant |
| Mandatory / voluntary registration threshold | AED 375,000 / AED 187,500 | Confirm with the accountant |
| Simplified invoice threshold, issue deadline | AED 10,000; 14 days after supply | Confirm with the accountant |
| E-invoicing pilot | From 2026-07-01, selected taxpayers | Ministerial Decision 244 of 2025 (MoF summary) |
| E-invoicing phase for revenue of AED 50 million or more | Live by 2027-01-01 | KPMG summary of the decisions: confirm in the decision |
| Phase for revenue under AED 50 million | ASP by 2027-03-31, live by 2027-07-01 | KPMG summary: confirm |
| Government entities | Live by 2027-10-01 | KPMG summary: confirm |

## Edge cases

| Case | Expected behaviour |
|---|---|
| Exclusive line 200.00 AED at 5% | VAT 10.00, gross 210.00 |
| Inclusive price 105.00 AED | VAT 5.00, net 100.00 |
| Inclusive price 9.99 AED | VAT 0.48 (`999 × 500 ÷ 10500` rounded once), net 9.51 |
| TRN with 14 digits, or Arabic-Indic digits | 14 → `400 VALIDATION_FAILED`, `trn_invalid`; Arabic-Indic digits are normalised and accepted |
| USD invoice | Lines in USD; VAT also stored in AED with the rate and its date |
| Export of goods, zero-rated | `Treatment = 'ZeroRated'`, rate 0, reason stored; not a missing rate |
| Rate row changes on a future date | Invoices with a tax point before it keep the old rate; a late-issued invoice uses its tax point's rate |
| Customer asks to change the buyer on an issued invoice | Tax credit note for the whole invoice and a new invoice; the old number stays |
| Staff issues another tenant's draft id | `404 INVOICE_NOT_FOUND`; the counter is untouched |
| ASP submission times out | Status `Unknown`; the job looks the document up with the provider before any resend |
| Data at 100×: 150,000 invoices at month end | Batched issue with one counter reservation per batch; ASP submissions drain through the outbox with bounded concurrency, never inside the issuing transaction |
| Twice / parallel: two requests issue the same draft | Conditional update on `Status = 'draft'`; one wins, the other `409 INVOICE_NOT_DRAFT` |

## Example — Standard, Bun

```ts
import { VatExclusive, VatInclusive } from "@app/billing/Vat"
import { AsciiDigits } from "@app/contracts/Digits"

const TrnInvalid = () => new AppError("VALIDATION_FAILED", 400, [{ Field: "Trn", Code: "trn_invalid" }])

export function ParseTrn(Input: string) {
  if (Input.length > 32) throw TrnInvalid()
  const Clean = AsciiDigits(Input).replace(/[\s-]/g, "")
  if (!/^[0-9]{15}$/.test(Clean)) throw TrnInvalid()
  return Clean
}

type TTreatment = "Standard" | "ZeroRated" | "Exempt" | "OutOfScope" | "ReverseCharge"

export function UaeLine(AmountMinor: bigint, RateBps: bigint, Treatment: TTreatment, PricesIncludeVat: boolean) {
  const Rate = Treatment === "Standard" ? RateBps : 0n
  const Amounts = PricesIncludeVat ? VatInclusive(AmountMinor, Rate) : VatExclusive(AmountMinor, Rate)
  return { ...Amounts, VatRateBps: Rate, Treatment }
}
```

The `Standard` rate comes from the `TaxRates` row in force at the line's tax point. Checked under Bun 1.4 with `vat-egypt.md`'s functions: 20000n exclusive at 500n gives VAT 1000n; 10500n inclusive gives VAT 500n and net 10000n; 999n inclusive gives VAT 48n; `ParseTrn("١٠٠٣٤٥٦٧٨٩٠٠٠٠٣")` returns the ASCII digits and a 14-digit TRN throws.

## Verify

- [ ] `[M]` No `0.05` or `1.05` literal; rates come from dated rows.
- [ ] `[M]` Non-standard lines always carry a treatment reason (database `CHECK`).
- [ ] `[S]` A USD invoice prints VAT in AED with the stored rate.
- [ ] `[A]` An ASP timeout followed by a retry results in one document at the provider (mock records one submit).

## Pitfalls

- **Reverse charge computed as 5% on our invoice** → the buyer is charged VAT twice → rate 0 with a note.
- **Simplified invoice issued to a registered business above the threshold** → the buyer cannot recover VAT → type decided by the rule at issue.
- **E-invoice phase dates in code** → wrong start for every tenant → tenant setting from the accountant.

## Related

`domains/billing/vat-egypt.md` · `domains/mena/saudi-vat.md` · `domains/accounting/e-invoice-egypt.md` · `domains/accounting/credit-notes.md` · `domains/accounting/multi-currency.md` · `domains/mena/multi-country-localisation.md`
