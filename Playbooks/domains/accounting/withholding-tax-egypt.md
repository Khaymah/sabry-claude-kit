# Withholding tax (Egypt)

- **Situation:** "ضريبة الخصم والاضافة", "خصم من المنبع", deducting tax when paying a supplier, rates by type of service or supply, thresholds, exempt suppliers, withholding certificates, quarterly return, customers who withhold from our receipts.
- **Skip when:** the tenant is not required to withhold and no customer withholds from it; confirm with the owner's accountant before assuming.
- **Decision:** rates, thresholds and categories live in an effective-dated configuration table maintained by a permitted role, never in code; withholding is computed at payment time on the net (pre-VAT) amount being paid, with the rate in force on the payment date, stored on the payment with the rate used, and posted to a `WhtPayable` liability; certificates and the periodic return are generated from those stored rows. The rates, base and threshold rules the accountant confirms win over every default here. This is engineering guidance, not tax advice.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few supplier types, deduction at payment, a report for the accountant |
| Standard | Effective-dated rates, exemptions, partial payments, certificates, quarterly totals |
| Advanced | Withholding by our customers on receivables, return file export, many tenants with different obligations |

## Rules

### Minimum — always, never cut

- `WhtCategories (Id, Code, NameAr)` and `WhtRates (Id, CategoryId, RateBps, ThresholdMinor, EffectiveFrom date, EffectiveTo date)` with no overlapping ranges per category (exclusion constraint on `daterange("EffectiveFrom", "EffectiveTo")`, which needs `btree_gist` for the category column; `EffectiveTo` is exclusive, null = open-ended); seeded from the accountant's list, changed only by a role, audited (`backend/data/audit-log.md`).
- Each supplier (or each bill line) carries a `WhtCategoryId`; a supplier with no category → payment blocked with 422 `WHT_CATEGORY_MISSING` when the tenant is a withholding agent.
- Withholding is computed when the payment is made, not when the bill is entered: base = net amount being paid (excluding VAT, `domains/billing/vat-egypt.md`), rate = the one effective on the payment date in `Africa/Cairo`.
- `WhtMinor = Base * RateBps / 10000` with the stated rounding (default half-up), integers only (`backend/data/money.md`); the payment stores `WhtCategoryId`, `RateBps`, `BaseMinor`, `WhtMinor` and is never recomputed.
- Posting: debit Payables (gross allocated), credit Bank (gross − WHT), credit `WhtPayable` (`domains/accounting/general-ledger.md`). The bill's open amount drops by the gross allocated, so WHT does not leave a phantom balance.
- Every rate read and every payment write is tenant-scoped where rates are per tenant; the rate table itself may be global, read-only to tenants.

### Standard — adds

- Threshold is evaluated as the configuration says (per payment, per bill, or cumulative per supplier per period); the rule type is a column, not an assumption.
- Exemptions: `SupplierExemptions (SupplierId, CertificateNo, ValidFrom, ValidTo, FileId)`; a payment dated inside a valid exemption withholds 0 and stores the exemption id; an expired one withholds normally.
- Partial payments of one bill: each payment withholds on its own share of the net; the final payment withholds on the remaining base so total WHT equals the bill's net × rate.
- A supplier credit note after payment reduces later withholding bases; a refund of WHT already remitted is a manual adjustment by the accountant, never automatic.
- Certificates: one per supplier per period (or per payment, as configured), numbered gaplessly per tenant and year, generated from stored payment rows, Arabic PDF, regenerated identically on request.
- Period totals per category and supplier tax id for the return; rows dated in a closed period cannot change (`domains/accounting/period-close.md`).
- Supplier tax registration number validated at the edge (format from configuration) before any certificate is issued.

### Advanced — adds

- Receivables side: a customer pays net of withholding; the receipt records `WhtReceivableMinor` with the customer's certificate number; posting debits Bank and `WhtReceivable` and credits Receivables for the gross; missing certificates are listed per customer.
- Return export in the format the authority's portal currently accepts, from configuration; a generated return is stored with its period and is immutable.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Bill net 10,000.00 + VAT 1,400.00, rate 1% (example value), paid in full | Base 10,000.00; WHT 100.00; bank 11,300.00; payable cleared 11,400.00 |
| Same bill paid 60% then 40% | First WHT on 6,000.00 base = 60.00; second on the remaining 4,000.00 = 40.00; total 100.00 |
| Rate changes on 1 July; bill entered in June, paid on 2 July | Old row ends `EffectiveTo` 1 July (exclusive), new row starts 1 July; the new rate applies to the 2 July payment |
| Payment below the configured per-payment threshold | WHT 0, stored with reason `BelowThreshold` |
| Cumulative threshold crossed by the third payment in the period | Third payment withholds on the base the configuration defines; earlier payments are not reopened unless the rule says so |
| Supplier exemption expired yesterday | Withholds normally; UI shows the expired certificate |
| Supplier with no category, tenant is a withholding agent | 422 `WHT_CATEGORY_MISSING`; nothing paid |
| Payment at 23:40 Cairo on 30 June | Belongs to Q2 and the rate in force on 30 June |
| Old rows: payments made before WHT tracking | Not recomputed; the accountant enters an opening `WhtPayable` balance |
| Data at 100×: quarterly totals over 500k payments | One grouped query on `(TenantId, PaymentDate, WhtCategoryId)`; certificates generated as a background job per supplier |
| Payment request with another tenant's supplier or bill id, or a tenant user editing the global rate table | Supplier and bill looked up with the tenant filter → `404`; rate rows change only through the platform role → `403`; the rate is never taken from the request |
| Twice / parallel: the same payment submitted twice | Payment idempotency key (`backend/reliability/idempotency.md`); one payment, one WHT row, one certificate line |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RateOn(Tx: TTx, CategoryId: string, PaymentDate: string) {
  const [Rate] = await Tx.select().from(WhtRates).where(and(
    eq(WhtRates.CategoryId, CategoryId),
    lte(WhtRates.EffectiveFrom, PaymentDate),
    or(isNull(WhtRates.EffectiveTo), gt(WhtRates.EffectiveTo, PaymentDate))))
  if (!Rate) throw new AppError("WHT_RATE_MISSING", 422, { CategoryId, PaymentDate })
  return Rate
}

export function Withholding(BillNetMinor: bigint, NetWithheldBaseSoFar: bigint, PayingNetMinor: bigint, IsFinal: boolean, RateBps: bigint, ThresholdMinor: bigint) {
  const Base = IsFinal ? BillNetMinor - NetWithheldBaseSoFar : PayingNetMinor
  if (Base < ThresholdMinor) return { BaseMinor: Base, WhtMinor: 0n, Reason: "BelowThreshold" }
  return { BaseMinor: Base, WhtMinor: (Base * RateBps + 5_000n) / 10_000n, Reason: null }
}
```

The net share of a partial gross payment is `Gross × BillNet ÷ BillGross`, rounded once; the final payment uses the remainder. Thresholds of the cumulative kind need the supplier's period total, read with the supplier row locked.

## Verify

- [ ] `[M]` No WHT rate or threshold literal exists in `src/` outside seeds and tests.
- [ ] `[M]` A payment stores the rate used; changing the rate table later leaves it unchanged.
- [ ] `[S]` Two partial payments withhold in total exactly net × rate.
- [ ] `[S]` A certificate regenerated a month later is byte-identical in content.
- [ ] `[A]` Receivable-side WHT reduces the customer's open balance by the gross.

## Pitfalls

- **Rates hard-coded in a switch** → a law change needs a deploy and rewrites history → effective-dated table.
- **WHT computed on the gross including VAT** → over-withholding → net base.
- **Withholding at bill entry** → wrong rate when payment happens after a change, and no WHT on partial payments → compute at payment.

## Related

`domains/accounting/accounts-payable.md` · `domains/billing/vat-egypt.md` · `domains/accounting/general-ledger.md` · `domains/accounting/period-close.md` · `backend/data/money.md` · `backend/data/audit-log.md`
