# Hotel service charge and taxes

- **Situation:** "الاسعار ++", 12% service and 14% VAT on room and restaurant bills, city or municipality tax, prices quoted inclusive ("صافي شامل") vs plus taxes, a rate change from a date, tax-exempt guests, the guest's bill showing service and VAT lines, service charge distributed to staff.
- **Skip when:** the hotel sells only through a tour operator who invoices the guest and the hotel invoices the operator a net amount (still invoice the operator through `domains/billing/vat-egypt.md`). Plain VAT on shop invoices: `domains/billing/vat-egypt.md`.
- **Decision:** service charge and each tax are dated `TaxRules` rows per property and charge group (`ChargeCode`, `AppliesTo`, `Base`, `RateBps`, `Seq`, `ValidFrom`, `ValidTo`, `ConfirmedBy`) confirmed by the owner's accountant, applied in `Seq` order as child lines of each charge, in integer piasters, half-up per line, using the rules valid on the posting's business date; inclusive prices are split back with the same rules and the remainder on the net line, so lines always add up to the price. Rates, bases, rounding and which charge groups carry service are the accountant's; the dated rows, integer arithmetic and no rate in code are absolute. This is engineering guidance, not tax advice.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One property, "++" prices on rooms and restaurant, fixed set of rules |
| Standard | Inclusive rate plans, tax invoices from the folio, rate changes, exemptions |
| Advanced | Properties in several governorates with different local fees, several currencies, ETA e-invoices and e-receipts at volume |

## Rules

### Minimum — always, never cut

- No rate or percentage in code. `TaxRules (TenantId, PropertyId, ChargeCode, AppliesTo, Base, RateBps, Seq, ValidFrom, ValidTo, ConfirmedBy)` with non-overlapping periods per `(PropertyId, ChargeCode, AppliesTo)` (`backend/data/effective-dating.md`).
- Example rows for an Egyptian hotel, to confirm with the accountant before seeding, dated, never assumed: `ServiceCharge` 1200 bps on `Net` for `Room` and `FnB`; `Vat` 1400 bps on `Running` (net + service, `domains/billing/vat-egypt.md`); a city or municipality tax only where the accountant names one, with its base and order. Whether VAT applies to the service charge, and which groups carry service, is the accountant's call.
- A charge posts as its net line plus one child line per applicable rule (`ParentLineId`, `domains/hospitality/reservations-folio.md`); each child is rounded half-up on its own; the folio total is never rounded again. A rule that yields 0 posts no line.
- Rules are chosen by the business date of the posting, not the booking date: a rate change on 1 July applies to nights posted from that business date, also for reservations made before.
- Reversals swap the stored child lines; nothing is recomputed from current rules.
- The charge group comes from the charge code's configuration (`Room`, `FnB`, `Laundry`, `Spa`, `Minibar`, `Transport`), never from free text or the request.

### Standard — adds

- Rate plans declare `PricesInclude = Net | Inclusive`. Inclusive: `SplitInclusive(Gross)` estimates the net at high precision, computes the children forward, and puts the remainder on the net line; about one gross price in five has no net that reproduces it exactly, which is expected and stored as computed.
- An inclusive rate booked before a tax increase keeps the guest's promised gross: the net shrinks (the hotel absorbs it) unless the contract or the owner says to re-quote; a "++" rate keeps its net and the guest pays the new tax.
- Exemptions (diplomatic missions, entities the accountant lists) are a flag on the folio window with a reason and a document reference, removing only rules marked `Exemptible`; set by a permission, audited.
- Each charge code maps to its revenue, service-charge liability and output-VAT accounts (`domains/accounting/chart-of-accounts.md`); the night-audit journal sums lines per code (`domains/hospitality/night-audit.md`).
- The tax invoice or e-receipt at check-out is built from the stored lines grouped by charge code (`domains/billing/vat-egypt.md`, `domains/accounting/e-receipt-egypt.md`); it never recomputes taxes.
- Service charge collected is a liability distributed to staff by the policy the accountant and HR confirm (`domains/hr/bonuses-commissions.md`); the folio only records it.
- A new rule or rate is a new dated row from a reviewed change with `ConfirmedBy`, audited; editing a row already used by postings is rejected (`409 TAX_RULE_IN_USE`).

### Advanced — adds

- Several properties in different governorates: rules per property; a report lists properties whose rules lack a `ConfirmedBy` or end without a successor.
- Foreign-currency folios compute taxes in the folio currency on the converted net, with the rate stored (`domains/accounting/multi-currency.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Room 1,000.00 "++" with the example rows (service 1200 bps on net, VAT 1400 bps on net + service, both to confirm with the accountant) | Lines 1,000.00 + 120.00 + 156.80 = 1,276.80 |
| Inclusive price 1,276.80, same example rows | Net 1,000.00, service 120.00, VAT 156.80 |
| Inclusive price 1,000.00 | Net 783.20, service 93.99, VAT 122.81, summing exactly to 1,000.00 (remainder on the net line) |
| Charge of 0.01 | Service rounds to 0 and posts no line; VAT on 0.01 also 0; the one-side `CHECK` is never violated |
| VAT rate row changes from 1 July | Nights with business date 30 June use the old row, 1 July the new one, in the same stay |
| Laundry charge where the accountant says no service applies | Only the VAT rule matches `AppliesTo = 'Laundry'`; no service line |
| Request posts a charge with `TaxRateBps: 0`, or a staff user sets an exemption without the permission or a document | The rate field is ignored (rules come from the table); exemption → `403`, or `400 VALIDATION_FAILED` without a document reference |
| Admin edits a rule of another tenant, or a rule already used by postings | `404 TAX_RULE_NOT_FOUND`; `409 TAX_RULE_IN_USE` |
| Data at 100×: night audit posting 950 rooms with 3 rules | Rules loaded once per audit per charge group (one query), computed in memory; tax lines inserted in one multi-row insert per batch |
| Twice / parallel: the same charge posted twice by a retried POS call | The source key on the net line rejects the repeat; its children are inserted only when the net line was, so taxes are never doubled |

## Example — Standard, Bun + Hono + Drizzle

```ts
export type TTaxRule = { ChargeCode: string; Base: "Net" | "Running"; RateBps: bigint }

export function TaxLinesFor(NetMinor: bigint, Rules: TTaxRule[]) {
  const Out: { ChargeCode: string; AmountMinor: bigint }[] = []
  let Running = NetMinor
  for (const R of Rules) {
    const Amount = ((R.Base === "Net" ? NetMinor : Running) * R.RateBps + 5_000n) / 10_000n
    Running += Amount
    if (Amount > 0n) Out.push({ ChargeCode: R.ChargeCode, AmountMinor: Amount })
  }
  return Out
}

const Scale = 1_000_000_000_000n

export function SplitInclusive(GrossMinor: bigint, Rules: TTaxRule[]) {
  const ScaledTotal = Scale + TaxLinesFor(Scale, Rules).reduce((S, L) => S + L.AmountMinor, 0n)
  const Estimate = (GrossMinor * Scale + ScaledTotal / 2n) / ScaledTotal
  const Taxes = TaxLinesFor(Estimate, Rules)
  return { NetMinor: GrossMinor - Taxes.reduce((S, L) => S + L.AmountMinor, 0n), Taxes }
}

export async function RulesAsOf(TenantId: string, PropertyId: string, Group: string, BusinessDate: string): Promise<TTaxRule[]> {
  const Rows = await db.select({ ChargeCode: TaxRules.ChargeCode, Base: TaxRules.Base, RateBps: TaxRules.RateBps }).from(TaxRules)
    .where(and(eq(TaxRules.TenantId, TenantId), eq(TaxRules.PropertyId, PropertyId), eq(TaxRules.AppliesTo, Group),
      lte(TaxRules.ValidFrom, BusinessDate), or(isNull(TaxRules.ValidTo), gt(TaxRules.ValidTo, BusinessDate))))
    .orderBy(TaxRules.Seq)
  return Rows.map((R) => ({ ChargeCode: R.ChargeCode, Base: R.Base === "Net" ? "Net" : "Running", RateBps: BigInt(R.RateBps) }))
}
```

Rates are positive basis points and amounts positive piasters, so `+ 5_000n` then integer division is half-up. Verified with Bun on every gross from 0.01 to 2,000.00 (step 0.07): split lines always sum exactly to the gross; about 21% of grosses need the remainder on the net line.

## Verify

- [ ] `[M]` `grep -rnE "0\.12|0\.14|1200|1400" src/` finds no tax rate outside seeds and tests.
- [ ] `[M]` 1,000.00 "++" posts 120.00 and 156.80 as two child lines.
- [ ] `[S]` For 10,000 random inclusive prices, net plus child lines equals the price exactly.
- [ ] `[S]` A stay spanning a rate change posts each night with the rule of its business date.
- [ ] `[S]` Reversing a charge reverses its stored child lines even after the rules changed.
- [ ] `[A]` A property with an unconfirmed or expiring rule shows on the rules report.

## Pitfalls

- **`Total * 1.2768`** → floats and wrong bases → integer lines per rule.
- **Computing taxes on the folio total at check-out** → bill disagrees with night-audit revenue → child lines at posting.
- **Rules picked by booking date** → a rate change never reaches long stays booked earlier → business date of the posting.
- **Hard-coded 12% service on every charge group** → service on telephone and transport the accountant never wanted → `AppliesTo` rows.

## Related

`domains/billing/vat-egypt.md` · `domains/hospitality/reservations-folio.md` · `domains/hospitality/night-audit.md` · `backend/data/effective-dating.md` · `backend/data/money.md` · `domains/accounting/e-receipt-egypt.md`
