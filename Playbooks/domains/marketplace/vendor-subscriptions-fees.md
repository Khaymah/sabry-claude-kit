# Vendor subscriptions and platform fees

- **Situation:** the marketplace charges vendors more than a commission: a monthly plan (Basic, Pro) with listing limits and a lower commission, listing fees, label and penalty fees, upgrading mid-month, fees taken from the vendor's earnings or charged to a card, a vendor with no sales who still owes the plan fee, and the monthly tax invoice from the platform to each vendor with VAT ("فاتورة العمولة للتاجر"), "the fees on my statement don't match the invoice".
- **Skip when:** the platform takes only a commission and invoices nothing (then `domains/marketplace/commissions.md` alone); vendors are not businesses the platform invoices.
- **Decision:** every fee is a vendor ledger entry with its own `Kind`, written once per cause (plan period, listing, shipment, incident) and netted from the vendor's balance by default; the platform's tax invoice to the vendor is issued once per `(VendorId, Month)` by grouping that month's fee entries by kind into net lines, adding VAT per line at the rate of the dated `TaxRates` row valid on the tax point, and posting that VAT as one more ledger entry, so statement, ledger and invoice always reconcile. Plans, prices, which kinds are taxable and the tax point are the owner's and accountant's settings, and names and codes the project already uses win; one entry per cause, the unique invoice key and dated rates are absolute. This is engineering guidance, not tax advice.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One monthly plan fee or none, fees as ledger entries, monthly fee invoice |
| Standard | Several plans with limits and commission perks, mid-period changes, card or balance collection, VAT per line, e-invoice, credit notes for reversals |
| Advanced | Usage-tiered plans, annual plans with prepaid fees, withholding tax on fees, multi-currency vendors |

## Rules

### Minimum — always, never cut

- Fees are entries in `VendorLedgerEntries` (`domains/marketplace/vendor-payouts.md`) with `Kind` in `SubscriptionFee`, `ListingFee`, `Commission`, `ShippingLabel`, `Penalty`, `FeeVat`, unique `(TenantId, ReferenceType, ReferenceId, Kind)` on their cause (subscription period id, listing id, shipment id, vendor order id, invoice id); amounts in `bigint` minor units, VAT-exclusive.
- A plan period is billed once: the vendor subscription follows `domains/billing/subscriptions.md` (unique `(TenantId, SubscriptionId, PeriodStart)`), and the period's charge is the `SubscriptionFee` entry referencing that period.
- Plan prices, perks and limits are effective-dated rows (`backend/data/effective-dating.md`); the price and perks in force at the period start are stored on the period; a later price change never rewrites a billed period.
- `VendorFeeInvoices` unique `(TenantId, VendorId, Month)`; lines per fee kind with `NetMinor`, `VatRateBps`, `VatMinor`, `GrossMinor`; VAT per line rounded half-up once, totals are sums (`domains/billing/vat-egypt.md`); an issued invoice is never edited.
- Vendors read only their own fees and invoices (`VendorId` from the session, with `TenantId`); another vendor's invoice id → `404 INVOICE_NOT_FOUND`. Plan and price edits need a server-checked finance permission and are audited.

### Standard — adds

- Collection: by default fees net from the vendor's balance (negative balance allowed and recovered from releases, `vendor-payouts.md`); vendors with no sales for 2 periods are charged on the saved card with dunning (`domains/billing/dunning.md`); after the grace period the plan drops to the free plan, never deleting listings.
- Commission perk: subscribing creates a vendor-level commission rule valid for exactly the period (`domains/marketplace/commissions.md` resolution order), so an order's stored commission always shows which plan priced it.
- Listing limits are checked and taken atomically on a per-vendor counter (`domains/saas/plans-limits.md`); a downgrade leaves the vendor over limit (existing listings live, new ones blocked) until it drops below.
- Upgrade mid-period charges the prorated difference at once (`domains/billing/proration.md`); downgrade applies at the next period.
- Invoice run on the 1st at 03:00 Cairo for the previous Cairo month (`DayBounds`, `backend/data/time-zones.md`): sums fee entries of the taxable kinds per kind; the kinds that are taxable (commission, subscription, listing, label resold to the vendor; penalties per the accountant) are a dated setting.
- The invoice's VAT is posted as a `FeeVat` entry (−) referencing the invoice, so the vendor's balance carries the VAT it owes and the statement shows it as its own line.
- Commission reversals from refunds in the same month net into that month's commission line; reversals of commission invoiced in an earlier month that leave a kind negative are issued as a credit note against that invoice (`domains/accounting/credit-notes.md`), never as a negative invoice.
- The invoice is B2B: the vendor's legal name and tax registration number are snapshotted from the approved onboarding documents at issue (`domains/marketplace/vendor-onboarding.md`), and submitted as an e-invoice by a job enqueued in the issuing transaction (`domains/accounting/e-invoice-egypt.md`); its number comes from `NextNumber` taken last.

### Advanced — adds

- Annual plans paid up front are deferred revenue recognised monthly (`domains/accounting/deferred-revenue-recognition.md` when the books need it); a refund on cancellation follows the plan's dated refund rule.
- Vendors that withhold tax on their payments to the platform: the withholding is a dated per-vendor setting, recorded on settlement with the certificate (`domains/accounting/withholding-tax-egypt.md`).
- Volume-tiered plans pick the tier from the previous closed month and freeze it for the period.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Invoice job runs twice for November, or two workers at once | Unique `(TenantId, VendorId, Month)`: one invoice, one `FeeVat` entry, one number |
| VAT row changes on 2026-12-01 | November's invoice uses the row valid on its tax point date (last day of November); December's uses the new one |
| Commission 1,000.00 in October, all reversed by November refunds | November commission line nets them if same-month; the part relating to October's invoice → credit note against October |
| Vendor balance 150.00, plan fee 500.00 due | `SubscriptionFee` entry posted; balance −350.00; recovered from releases; card charged only by the no-sales rule |
| Plan price raised from 500.00 to 650.00 from January | Periods starting in January bill 650.00; a December period billed on 2026-12-01 stays 500.00 |
| Vendor upgrades on the 20th of a 30-day period | Prorated difference charged once (one entry keyed by the change id); the commission perk rule starts at the upgrade instant |
| Vendor changes its legal name after the invoice was issued | Issued invoice unchanged; a correction is a credit note and a new invoice |
| Vendor A requests vendor B's fee invoice PDF | `404 INVOICE_NOT_FOUND` |
| Data at 100×: 20k vendors, 50M ledger entries a month | Invoice run per vendor in its own short transaction, aggregation on `(TenantId, VendorId, CreatedAt)` with `Kind` filter for one month; vendors fed in pages of 500 |
| Twice / parallel: listing published twice in parallel | `ListingFee` unique on the listing id: one fee |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function IssueFeeInvoice(TenantId: string, VendorId: string, Month: string, TaxableKinds: string[]) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(Month)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Month", Code: "invalid" }])
  const First = `${Month}-01`
  const Last = new Date(Date.UTC(Number(Month.slice(0, 4)), Number(Month.slice(5, 7)), 0)).toISOString().slice(0, 10)
  return db.transaction(async (Tx) => {
    const [Head] = await Tx.insert(VendorFeeInvoices).values({ TenantId, VendorId, Month, Status: "Draft", NetMinor: 0n, VatMinor: 0n, GrossMinor: 0n, VatRateBps: 0 })
      .onConflictDoNothing({ target: [VendorFeeInvoices.TenantId, VendorFeeInvoices.VendorId, VendorFeeInvoices.Month] }).returning({ Id: VendorFeeInvoices.Id })
    if (!Head) return null
    const [Rate] = await Tx.select({ Bps: TaxRates.RateBasisPoints }).from(TaxRates)
      .where(and(eq(TaxRates.Code, "VAT"), lte(TaxRates.EffectiveFrom, Last))).orderBy(desc(TaxRates.EffectiveFrom)).limit(1)
    if (!Rate) throw new AppError("VAT_RATE_MISSING", 500)
    const Sums = await Tx.select({ Kind: VendorLedgerEntries.Kind, Net: sql<bigint>`-SUM(${VendorLedgerEntries.AmountMinor})`.mapWith(BigInt) })
      .from(VendorLedgerEntries)
      .where(and(eq(VendorLedgerEntries.TenantId, TenantId), eq(VendorLedgerEntries.VendorId, VendorId), inArray(VendorLedgerEntries.Kind, TaxableKinds),
        gte(VendorLedgerEntries.CreatedAt, DayBounds(First, "Africa/Cairo").Start), lt(VendorLedgerEntries.CreatedAt, DayBounds(Last, "Africa/Cairo").End)))
      .groupBy(VendorLedgerEntries.Kind)
    const Bps = BigInt(Rate.Bps)
    const Lines = Sums.filter((S) => S.Net > 0n).map((S) => {
      const VatMinor = (S.Net * Bps + 5_000n) / 10_000n
      return { TenantId, InvoiceId: Head.Id, Kind: S.Kind, NetMinor: S.Net, VatRateBps: Rate.Bps, VatMinor, GrossMinor: S.Net + VatMinor }
    })
    const Negative = Sums.filter((S) => S.Net < 0n).map((S) => S.Kind)
    if (Negative.length) await Enqueue(Tx, TenantId, "VendorFees.CreditNote", { VendorId, Month, Kinds: Negative })
    if (Lines.length === 0) {
      await Tx.update(VendorFeeInvoices).set({ Status: "Empty" }).where(and(eq(VendorFeeInvoices.TenantId, TenantId), eq(VendorFeeInvoices.Id, Head.Id)))
      return null
    }
    await Tx.insert(VendorFeeInvoiceLines).values(Lines)
    const Net = Lines.reduce((S, L) => S + L.NetMinor, 0n)
    const Vat = Lines.reduce((S, L) => S + L.VatMinor, 0n)
    await Tx.insert(VendorLedgerEntries).values({ TenantId, VendorId, ReferenceType: "FeeInvoice", ReferenceId: Head.Id, Kind: "FeeVat", AmountMinor: -Vat, Bucket: "Available" })
    await Tx.update(VendorBalances).set({ AvailableMinor: sql`${VendorBalances.AvailableMinor} - ${Vat}` })
      .where(and(eq(VendorBalances.TenantId, TenantId), eq(VendorBalances.VendorId, VendorId)))
    await Enqueue(Tx, TenantId, "Invoice.SubmitToAuthority", { InvoiceId: Head.Id, Type: "VendorFee" })
    const Seq = await NextNumber(Tx, TenantId, "VendorFeeInvoice", Number(Month.slice(0, 4)))
    await Tx.update(VendorFeeInvoices).set({ Status: "Issued", Number: `VF-${Month.slice(0, 4)}-${String(Seq).padStart(6, "0")}`, NetMinor: Net, VatMinor: Vat, GrossMinor: Net + Vat, VatRateBps: Rate.Bps })
      .where(and(eq(VendorFeeInvoices.TenantId, TenantId), eq(VendorFeeInvoices.Id, Head.Id)))
    return Head.Id
  })
}
```

The header insert is the claim: a second run finds the row and stops before reading anything. `Month` is a closed Cairo month; the run never issues the current month. The tax point (last day of the month here) is the accountant's dated setting.

Other stacks: the same unique header, grouped sums and dated rate lookup.

## Verify

- [ ] `[M]` For every vendor and closed month, the invoice net per kind equals the negated sum of that kind's ledger entries.
- [ ] `[M]` Running the invoice job twice issues one invoice and one number.
- [ ] `[S]` A rate change mid-year: invoices before and after carry their own stored rate.
- [ ] `[S]` A vendor balance after the run is lower by exactly the invoice VAT.
- [ ] `[A]` Withholding recorded per payment matches the certificates issued.

## Pitfalls

- **Invoice built from the plan price table instead of ledger entries** → invoice and statement disagree after any proration or reversal → group the entries.
- **VAT folded into the commission amount** → the vendor cannot reclaim input VAT, totals never tie → net lines plus a `FeeVat` entry.
- **Today's VAT rate on last month's invoice** → wrong tax after a change → the dated row at the tax point.

## Related

`domains/marketplace/commissions.md` · `domains/marketplace/vendor-payouts.md` · `domains/marketplace/marketplace-tax-invoicing.md` · `domains/billing/subscriptions.md` · `domains/billing/proration.md` · `domains/billing/dunning.md` · `domains/billing/vat-egypt.md` · `domains/accounting/e-invoice-egypt.md` · `domains/accounting/credit-notes.md` · `domains/saas/plans-limits.md`
