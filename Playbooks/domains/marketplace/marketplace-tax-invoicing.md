# Marketplace tax invoicing

- **Situation:** who issues the tax invoice or e-receipt to the buyer on a marketplace: the vendor (platform as agent) or the platform (platform as seller), one cart with five vendors, a vendor that is not VAT-registered, invoices numbered per vendor, submitting to the tax authority under the vendor's registration, the platform's own fee and shipping lines, refunds as credit notes per vendor, "the buyer got one invoice for three sellers", "a vendor's e-invoice token expired".
- **Skip when:** one seller (`domains/commerce/order-invoices.md`); the platform's invoices to vendors for commission and fees (`domains/marketplace/vendor-subscriptions-fees.md`).
- **Decision:** the selling model is a dated tenant setting confirmed by the owner's lawyer and accountant, default **agent**: each vendor order gets its own buyer-facing document in the vendor's name, from the vendor order's stored lines and taxes and the vendor tax profile valid at the tax point, numbered in a per-vendor gapless series (`NextNumber` with kind `VendorSales:<VendorId>`), issued once per vendor order and submitted to the authority under the vendor's own registration; the platform's own supplies (service fee, platform-run shipping) are a separate platform document. Rates, thresholds, discount treatment and the tax point are dated settings, and names and codes the project already uses win; one document per vendor order, snapshots and credit notes for changes are absolute. This is engineering guidance, not tax advice.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Agent model, a simple receipt per vendor order with the vendor's details |
| Standard | Vendor tax profiles, VAT-registered and unregistered vendors, per-vendor numbering, B2B and B2C documents, e-invoice and e-receipt submission on the vendor's credentials, credit notes, payout gating |
| Advanced | Platform-as-seller model with vendor-to-platform invoices, cross-border vendors, monthly VAT summaries per vendor |

## Rules

### Minimum — always, never cut

- One buyer-facing document per vendor order (or per vendor shipment when the tenant invoices per delivery), unique `(TenantId, VendorOrderId)` and `(TenantId, VendorId, Number)` (numbers repeat across vendors, so the number guard of `backend/data/ids-and-numbers.md` includes `VendorId`); never one document mixing vendors, because each vendor is a different seller with its own tax registration.
- Lines, net, VAT and gross are copied from the vendor order's stored lines (`domains/commerce/checkout-tax-shipping-totals.md`); nothing is repriced; document totals equal the vendor order's.
- The seller block is a snapshot of `VendorTaxProfiles(VendorId, LegalName, TaxRegistrationNo, VatRegistered, ConnectionId, ValidFrom, ValidTo)` valid at the tax point, taken from approved onboarding documents (`domains/marketplace/vendor-onboarding.md`); a later name or registration change never alters an issued document.
- Issuing locks the vendor order row (with `TenantId`), returns the existing document if any, and takes the number last; a retry or a parallel call never burns a number.
- A vendor reads only its own documents, a buyer only the documents of its orders; any other id → `404 INVOICE_NOT_FOUND`. Downloads are generated once and served after the check (`backend/files/pdf-generation.md`).

### Standard — adds

- VAT status is per vendor and dated: a VAT-registered vendor's lines carry VAT at the rate of the dated `TaxRates` row decided at checkout (`domains/billing/vat-egypt.md`); an unregistered vendor's lines carry none, and the checkout computed them that way from the same profile; a mismatch at issue is a `500 TAX_PROFILE_MISMATCH` alert, never a silent fix.
- Document type: B2B invoice when the buyer gave a company name and a tax registration number at checkout, otherwise a B2C e-receipt (`domains/accounting/e-invoice-egypt.md`, `domains/accounting/e-receipt-egypt.md`); thresholds that require buyer details on a receipt are dated settings.
- Tax point per the dated tenant setting (default prepaid at payment, COD at delivery, as `domains/commerce/order-invoices.md`); a COD vendor order refused at the door is never invoiced.
- Submission runs under the vendor's own authority credentials stored as a `Connections` row (`integrations/per-tenant-connections-credentials.md`); a vendor without valid credentials gets the document issued and queued as `AwaitingVendorCredentials`, the vendor is notified, and the vendor's payouts for orders whose documents are not accepted within the submission deadline (a dated setting confirmed with the owner's accountant) are held until they are (setting, default on).
- Discount treatment on the vendor's document: vendor-funded discounts reduce the line; how a platform-funded discount appears (as a discount, or as a payment by a third party so the vendor's taxable amount stays the commission base) is a dated setting the accountant chooses (`domains/marketplace/cross-vendor-cart-promotions.md`).
- The platform's service fee to the buyer, platform-run shipping and buyer protection fees go on a platform document in the platform's series, issued at the same tax point.
- Returns, cancellations after issue and dispute refunds create credit notes linked to the vendor's document and lines, capped per line, in the vendor's credit-note series, in the transaction that writes the refund (`domains/accounting/credit-notes.md`).
- Monthly report per vendor: documents, credit notes, VAT by rate, authority status, to support the vendor's own VAT return; the platform files nothing for the vendor unless contracted.

### Advanced — adds

- Platform-as-seller model (setting, lawyer-confirmed): the platform invoices the buyer for everything in its own series, and each vendor issues a periodic invoice to the platform for goods sold (or the platform self-bills with the vendor's agreement), netted against commissions in the payout.
- Withholding on amounts paid to vendors, when the accountant says it applies to the model, is a dated per-vendor rate recorded on each payout with certificates (`domains/accounting/withholding-tax-egypt.md`).
- Vendors outside Egypt: documents and tax per the dated settings for that vendor's country; never assumed from the buyer's.

## Edge cases

| Case | Expected behaviour |
|---|---|
| One cart, three vendors, two VAT-registered, one not | Three documents in three vendor series: two with VAT lines, one without; plus a platform document for the service fee |
| Issue job retried after a crash, or run twice at once | Vendor order lock and unique `(TenantId, VendorOrderId)`: one document, one number |
| Vendor changes legal name on the 10th; a prepaid order paid on the 9th, a COD order delivered on the 12th | Prepaid document carries the old name (tax point = payment); COD document the new name (tax point = delivery); issued documents never change |
| Vendor's authority token expired | Document issued, `AwaitingVendorCredentials`; vendor notified; payouts for that order held after the deadline |
| Buyer returns one of three units after issue | Credit note for one unit's stored share with the original line's VAT rate, linked to the line |
| COD parcel of vendor B refused at the door | No document for B (tax point is delivery); A and C unaffected |
| Vendor A requests vendor B's invoice PDF, or a buyer requests another buyer's | `404 INVOICE_NOT_FOUND` |
| Data at 100×: 1M vendor orders a month across 20k vendors | Issuing per vendor order in its own short transaction from a job; per-vendor counters spread number contention across 20k rows; authority submission batched per vendor connection within the authority's limits |
| Twice / parallel: payment webhook and delivery event both trigger issuing | Same lock and unique key: the second returns the existing document |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function IssueVendorOrderInvoice(Tx: TTx, TenantId: string, VendorOrderId: string, Buyer: { TaxRegistrationNo: string | null }, TaxPointAt: Date, Year: number) {
  const [Vo] = await Tx.select({ VendorId: VendorOrders.VendorId }).from(VendorOrders)
    .where(and(eq(VendorOrders.TenantId, TenantId), eq(VendorOrders.Id, VendorOrderId))).for("update")
  if (!Vo) throw new AppError("VENDOR_ORDER_NOT_FOUND", 404)
  const [Existing] = await Tx.select({ Id: VendorInvoices.Id }).from(VendorInvoices)
    .where(and(eq(VendorInvoices.TenantId, TenantId), eq(VendorInvoices.VendorOrderId, VendorOrderId)))
  if (Existing) return Existing.Id
  const [Profile] = await Tx.select().from(VendorTaxProfiles)
    .where(and(eq(VendorTaxProfiles.TenantId, TenantId), eq(VendorTaxProfiles.VendorId, Vo.VendorId), lte(VendorTaxProfiles.ValidFrom, TaxPointAt),
      or(isNull(VendorTaxProfiles.ValidTo), gt(VendorTaxProfiles.ValidTo, TaxPointAt))))
  if (!Profile) throw new AppError("VENDOR_TAX_PROFILE_MISSING", 409)
  const Lines = await Tx.select().from(VendorOrderLines).where(and(eq(VendorOrderLines.TenantId, TenantId), eq(VendorOrderLines.VendorOrderId, VendorOrderId)))
  if (!Profile.VatRegistered && Lines.some((L) => L.VatMinor !== 0n)) throw new AppError("TAX_PROFILE_MISMATCH", 500)
  const Net = Lines.reduce((S, L) => S + L.NetMinor, 0n)
  const Vat = Lines.reduce((S, L) => S + L.VatMinor, 0n)
  const Seq = await NextNumber(Tx, TenantId, `VendorSales:${Vo.VendorId}`, Year)
  const [Inv] = await Tx.insert(VendorInvoices).values({
    TenantId, VendorId: Vo.VendorId, VendorOrderId, TaxProfileId: Profile.Id, DocType: Buyer.TaxRegistrationNo ? "Invoice" : "Receipt",
    Number: `${Year}-${String(Seq).padStart(7, "0")}`, Status: "Issued", NetMinor: Net, VatMinor: Vat, GrossMinor: Net + Vat,
  }).returning({ Id: VendorInvoices.Id })
  await Tx.insert(VendorInvoiceLines).values(Lines.map((L) => ({ TenantId, InvoiceId: Inv.Id, VendorOrderLineId: L.Id, NetMinor: L.NetMinor, VatRateBps: L.VatRateBps, VatMinor: L.VatMinor, GrossMinor: L.GrossMinor })))
  await Enqueue(Tx, TenantId, "Invoice.SubmitToAuthority", { InvoiceId: Inv.Id, ConnectionId: Profile.ConnectionId, Type: "VendorSales" })
  return Inv.Id
}
```

`TaxPointAt` is the payment or delivery instant per the tax-point setting and `Year` its Cairo year; profiles are effective-dated without overlap per vendor (`backend/data/effective-dating.md`). Everything that can fail runs before `NextNumber`, so a refused issue never consumes a number; the vendor order lock serialises the payment and delivery triggers. The submission job reads the vendor's connection, and with none it sets `AwaitingVendorCredentials` instead of failing.

Other stacks: the same lock, unique key and per-vendor counter.

## Verify

- [ ] `[M]` No buyer-facing document has lines from more than one vendor.
- [ ] `[M]` Document totals equal the vendor order totals for every order in the suite.
- [ ] `[S]` Issuing twice in parallel yields one document and no gap in the vendor's series.
- [ ] `[S]` An unregistered vendor's documents carry no VAT; a mismatch raises the alert.
- [ ] `[A]` In platform-as-seller mode the vendor's periodic invoice to the platform equals its delivered sales for the period.

## Pitfalls

- **One invoice for the whole cart in the platform's name under the agent model** → the platform reports VAT on sales it never made, the vendors on none → one document per vendor order in the vendor's name.
- **One global number series** → vendor numbering gaps and collisions across sellers → `NextNumber` per vendor.
- **Seller details read live at download time** → reprints show a name the vendor changed later → snapshot at issue.

## Related

`domains/commerce/order-invoices.md` · `domains/marketplace/vendor-subscriptions-fees.md` · `domains/billing/vat-egypt.md` · `domains/accounting/e-invoice-egypt.md` · `domains/accounting/e-receipt-egypt.md` · `domains/accounting/credit-notes.md` · `domains/accounting/withholding-tax-egypt.md` · `integrations/per-tenant-connections-credentials.md` · `backend/data/ids-and-numbers.md`
