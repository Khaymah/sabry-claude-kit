# Order invoices (online store)

- **Situation:** "the customer wants an invoice for the order", "فاتورة ضريبية" with the company's tax number, when to issue the invoice for COD orders (at order or at delivery), invoice PDF download, e-receipt or e-invoice for online sales, customer asks to change the name on an issued invoice, cancelled or refused orders after an invoice was issued, gift cards on invoices.
- **Skip when:** VAT formulas, rates and immutability of issued invoices are `domains/billing/vat-egypt.md`; submission to the Tax Authority is `domains/accounting/e-invoice-egypt.md` (B2B) and `domains/accounting/e-receipt-egypt.md` (B2C); corrections are `domains/accounting/credit-notes.md`. This file is the bridge from an order to its tax document.
- **Decision:** an invoice is issued once per order (or per shipment when the tenant invoices per delivery) from the order's stored snapshot, never from the catalog, at the tax point the accountant sets as a dated tenant setting (default: prepaid orders at payment, COD orders at delivery); issuing is idempotent by a unique `(TenantId, OrderId, ShipmentId) NULLS NOT DISTINCT`, the number comes from `NextNumber` taken last under the order lock, and the document is a B2B e-invoice when the buyer gave a tax registration number, else a B2C e-receipt. This is engineering guidance, not tax advice; the accountant's rules win.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Not VAT-registered or no tax documents: an order confirmation PDF only, clearly not a tax invoice |
| Standard | VAT-registered store: invoices from orders, COD timing, PDFs, credit notes on returns |
| Advanced | Per-shipment invoices, B2B buyers with tax ids at volume, e-invoice and e-receipt submission at scale |

## Rules

### Minimum — always, never cut

- Invoice lines are copied from the `OrderLines` snapshot; nothing is repriced. Units cancelled before issue (`CancelledQuantity`: unshipped cancel, refused parcel, `domains/commerce/split-shipments-fulfilment.md`) are not billed: each line bills `Quantity − CancelledQuantity` with its discount share floored and VAT recomputed by the checkout `Vat` helper; with nothing cancelled the invoice totals equal the order's (`domains/commerce/checkout-tax-shipping-totals.md`).
- An issued invoice is never edited or deleted; a change of amounts, buyer name or tax id is a credit note plus, when needed, a new invoice (`domains/billing/vat-egypt.md`).
- Issuing locks the order row (tenant-filtered), returns the existing invoice if one exists for the scope, and only then takes the number, so a retry or a parallel call never burns a number or issues twice.
- Download routes load the invoice with `TenantId` and the caller's `CustomerId` (or the order's tracking token); any other id → `404 INVOICE_NOT_FOUND`.
- The PDF is generated once in the background from the stored invoice and kept; re-downloads serve the stored file (`backend/files/pdf-generation.md`).

### Standard — adds

- Tax point is a dated tenant setting confirmed by the accountant (`InvoiceAt`: `Payment` or `Delivery`, per payment method); the default issues COD orders at `Delivered`, so refused parcels never need a credit note.
- Units cancelled before issue go through order editing (`domains/commerce/order-editing.md`), so the order lines and totals are final when the invoice copies them.
- Buyer type: B2B when the checkout captured a company name and a tax registration number (validated at the edge as digits of the length the accountant confirms; stored on `OrderContacts`), else B2C. The order's buyer snapshot is what the invoice prints.
- Returns and post-issue cancellations create credit notes linked to the invoice lines, capped per line (`domains/accounting/credit-notes.md`), in the same transaction as the refund rows.
- Shipping and COD fees appear as their own invoice lines with their VAT; bundles print per component or as one line by the tenant setting (`domains/commerce/bundles-kits.md`).
- Gift cards: the sale of a gift card is not invoiced as a taxable supply by default and VAT is charged when it is redeemed against goods; the redemption appears as a payment, not a discount (confirm with the accountant; stored as a dated setting).
- Submission to the authority is a job enqueued in the issuing transaction (`Invoice.SubmitToAuthority`), following the e-invoice or e-receipt lifecycle; a rejected document is fixed by a credit note and a new document, never by editing.

### Advanced — adds

- Per-shipment invoices: scope `ShipmentId`, lines from `ShipmentLines` with each line's paid share per unit, the remainder on the shipment that completes the line, so the invoices of all shipments sum exactly to the order.
- Monthly check: every delivered or paid order older than 48 hours has an invoice; every invoice has an accepted authority status or an open alert.

## Edge cases

| Case | Expected behaviour |
|---|---|
| COD order refused at the door, `InvoiceAt = Delivery` | No invoice was issued; no credit note needed; the order ends cancelled |
| COD order with `InvoiceAt = Payment` requested at placement | `409 INVOICE_NOT_ISSUABLE`: COD is paid at the door, so it is issuable from `Delivered` |
| COD order of 3 units, the second parcel (1 unit) refused, `InvoiceAt = Delivery` | Invoice bills 2 units of that line with 2/3 of its discount (floored) and VAT recomputed on that base, plus shipping as charged; the refused unit is never on an invoice, no credit note |
| "Issue invoice" clicked twice, or the payment webhook and the admin both trigger it | Order row lock serialises them; the second returns the first invoice; one number used |
| Customer asks to add the company tax id after issue | Credit note for the whole invoice and a new B2B invoice; the old number stays in the sequence |
| Order paid fully with a gift card | Invoice issued with the full goods and VAT; the gift card shows as the payment method |
| Customer returns 1 of 3 units | Credit note for that line's paid share of one unit, linked to the invoice line; invoice untouched |
| Customer downloads another customer's invoice by changing the id | `404 INVOICE_NOT_FOUND` |
| Tax id `"12-345"`, letters, or 40 characters | `400 VALIDATION_FAILED` on `BuyerTaxId` at checkout; no B2B invoice from bad data |
| Old orders before invoices existed | Not invoiced retroactively unless the accountant asks; a backfill issues them in order date order with current numbers, flagged |
| Data at 100× (20,000 deliveries a day → 20,000 invoices) | Issued by the delivery transition in the same transaction (a few ms under the order lock); PDF and submission run as jobs in batches; the counter row is held only from `NextNumber` to commit |
| Twice / parallel: two delivery webhooks for one order | The status guard and the unique scope make the second a no-op; one invoice |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const OrderInvoices = pgTable("OrderInvoices", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  OrderId: uuid("OrderId").notNull(),
  ShipmentId: uuid("ShipmentId"),
  Number: text("Number").notNull(),
  Kind: text("Kind").$type<"EReceipt" | "EInvoice">().notNull(),
  BuyerTaxId: text("BuyerTaxId"),
  SubtotalMinor: bigint("SubtotalMinor", { mode: "bigint" }).notNull(),
  DiscountMinor: bigint("DiscountMinor", { mode: "bigint" }).notNull(),
  ShippingMinor: bigint("ShippingMinor", { mode: "bigint" }).notNull(),
  TaxMinor: bigint("TaxMinor", { mode: "bigint" }).notNull(),
  TotalMinor: bigint("TotalMinor", { mode: "bigint" }).notNull(),
  IssuedAt: timestamp("IssuedAt", { withTimezone: true }).notNull(),
}, (T) => [unique("OrderInvoicesOnePerScope").on(T.TenantId, T.OrderId, T.ShipmentId).nullsNotDistinct(), unique("OrderInvoicesNumber").on(T.TenantId, T.Number)])

const IssuableFrom = { Payment: ["Paid", "Processing", "Shipped", "Delivered", "Completed"], Delivery: ["Delivered", "Completed"] }
type TLine = { Id: string; Sku: string; Name: string; Billed: number; UnitPriceMinor: string; DiscountMinor: string; VatRateBps: number }

export async function IssueOrderInvoice(Tx: TTx, TenantId: string, OrderId: string, InvoiceAt: "Payment" | "Delivery", Zone: string, Now: Date) {
  const [Order] = await Tx.select().from(Orders).where(and(eq(Orders.TenantId, TenantId), eq(Orders.Id, OrderId))).for("update")
  if (!Order) throw new AppError("ORDER_NOT_FOUND", 404)
  const [Existing] = await Tx.select({ Id: OrderInvoices.Id, Number: OrderInvoices.Number }).from(OrderInvoices)
    .where(and(eq(OrderInvoices.TenantId, TenantId), eq(OrderInvoices.OrderId, OrderId), isNull(OrderInvoices.ShipmentId)))
  if (Existing) return Existing
  const At = Order.PaymentMethod === "COD" ? "Delivery" : InvoiceAt
  if (!IssuableFrom[At].includes(Order.Status)) throw new AppError("INVOICE_NOT_ISSUABLE", 409, { Status: Order.Status })
  const Rows = await Tx.execute<TLine>(sql`
    SELECT "Id", "Sku", "Name", ("Quantity" - "CancelledQuantity") AS "Billed", "UnitPriceMinor"::text AS "UnitPriceMinor",
      ("DiscountMinor" * ("Quantity" - "CancelledQuantity") / "Quantity")::text AS "DiscountMinor", "VatRateBps"
    FROM "OrderLines" WHERE "TenantId" = ${TenantId} AND "OrderId" = ${OrderId} AND "Quantity" > "CancelledQuantity" ORDER BY "Id"`)
  if (Rows.length === 0) throw new AppError("INVOICE_NOT_ISSUABLE", 409, { Status: Order.Status })
  const Lines = Rows.map((R) => {
    const Gross = BigInt(R.UnitPriceMinor) * BigInt(R.Billed)
    const DiscountMinor = BigInt(R.DiscountMinor)
    return { ...R, Gross, DiscountMinor, TaxMinor: Vat(Gross - DiscountMinor, BigInt(R.VatRateBps), Order.PricesIncludeVat) }
  })
  const Sum = (F: (L: (typeof Lines)[number]) => bigint) => Lines.reduce((S, L) => S + F(L), 0n)
  const SubtotalMinor = Sum((L) => L.Gross), DiscountMinor = Sum((L) => L.DiscountMinor), TaxMinor = Sum((L) => L.TaxMinor) + Order.ShippingTaxMinor
  const TotalMinor = SubtotalMinor - DiscountMinor + Order.ShippingMinor + (Order.PricesIncludeVat ? 0n : TaxMinor)
  const [Buyer] = await Tx.execute<{ BuyerTaxId: string | null }>(sql`SELECT "BuyerTaxId" FROM "OrderContacts" WHERE "TenantId" = ${TenantId} AND "OrderId" = ${OrderId}`)
  const Year = TenantYear(Now, Zone)
  const Seq = await NextNumber(Tx, TenantId, "Invoice", Year)
  const [Invoice] = await Tx.insert(OrderInvoices).values({
    TenantId, OrderId, Number: `INV-${Year}-${String(Seq).padStart(6, "0")}`, Kind: Buyer?.BuyerTaxId ? "EInvoice" : "EReceipt", BuyerTaxId: Buyer?.BuyerTaxId ?? null,
    SubtotalMinor, DiscountMinor, ShippingMinor: Order.ShippingMinor, TaxMinor, TotalMinor, IssuedAt: Now,
  }).returning({ Id: OrderInvoices.Id, Number: OrderInvoices.Number })
  await Tx.insert(OrderInvoiceLines).values(Lines.map((L) => ({ TenantId, InvoiceId: Invoice.Id, OrderLineId: L.Id, Sku: L.Sku, Name: L.Name, Quantity: L.Billed, UnitPriceMinor: BigInt(L.UnitPriceMinor), DiscountMinor: L.DiscountMinor, VatRateBps: L.VatRateBps, TaxMinor: L.TaxMinor })))
  await EnqueueMany(Tx, TenantId, [
    { Name: "Invoice.RenderPdf", Data: { InvoiceId: Invoice.Id }, DedupeKey: `pdf:${Invoice.Id}` },
    { Name: "Invoice.SubmitToAuthority", Data: { InvoiceId: Invoice.Id }, DedupeKey: `eta:${Invoice.Id}` },
  ])
  return Invoice
}
```

`OrderInvoiceLines` mirrors the order line snapshot columns; `Vat` is the helper of `domains/commerce/checkout-tax-shipping-totals.md`, so a line billed in full gets exactly the order line's `TaxMinor`, and `Orders.ShippingTaxMinor` is the stored shipping VAT. A COD order's payment is its delivery, so it is never issuable before `Delivered`. `NextNumber` is called after every check that can fail, so a rollback cannot leave a gap that matters; the unique scope index backs up the lock.

Other stacks: the same order: lock, check existing, number last, copy snapshot, enqueue.

## Verify

- [ ] `[M]` Changing a product price after issue leaves the invoice and its PDF unchanged.
- [ ] `[M]` Ten parallel issue calls for one order produce one invoice and one number.
- [ ] `[S]` A refused COD order with `InvoiceAt = Delivery` has no invoice and no credit note.
- [ ] `[S]` A partial return creates a credit note whose amount equals the refunded line share.
- [ ] `[A]` Per-shipment invoices of a split order sum to the order totals.

## Pitfalls

- **Invoice built from current product prices** → invoice disagrees with what was charged → order snapshot.
- **Issuing COD invoices at placement** → a credit note for every refused parcel → issue at delivery by setting.
- **Number taken before the existence check** → gaps and duplicates on retries → lock, check, number last.
- **Gift card redemption shown as a discount** → VAT under-declared → payment method.

## Related

`domains/billing/vat-egypt.md` · `domains/accounting/e-invoice-egypt.md` · `domains/accounting/e-receipt-egypt.md` · `domains/accounting/credit-notes.md` · `backend/files/pdf-generation.md` · `backend/data/ids-and-numbers.md`
