# Credit notes

- **Situation:** "اشعار دائن", correcting or reducing an issued invoice, partial credit for one line or a price adjustment, return of goods on credit, credit note that must not exceed the invoice, its VAT and its effect on reports and customer balance.
- **Skip when:** invoices are never issued as tax documents and corrections happen before issue (drafts). Refund money movement is `domains/billing/refunds.md`; VAT formulas and invoice immutability are `domains/billing/vat-egypt.md`.
- **Decision:** a credit note is its own issued document linked to one original invoice and, per line, to the original line; it carries its own numbering, net, VAT and gross computed with the original line's rate, and the sum of credits per original line can never exceed that line (checked with the invoice locked in the same transaction). It posts the mirror of the invoice's entry for the credited amounts and reduces the customer's open balance through allocation. Numbering scheme, reason codes and status code the owner or project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Full credit of an invoice, one VAT rate |
| Standard | Partial and per-line credits, quantity and price credits, allocation to the open balance or a refund |
| Advanced | E-invoice submission of credit notes, credits across currencies, credit notes without a source invoice (policy) |

## Rules

### Minimum — always, never cut

- `CreditNotes (Id, TenantId, Number, InvoiceId, IssueDate, Reason, Status, NetMinor, VatMinor, GrossMinor, Currency, Rate)` and `CreditNoteLines (Id, TenantId, CreditNoteId, InvoiceLineId, Quantity, NetMinor, VatRateBps, VatMinor, GrossMinor)`.
- A credit note references an issued invoice of the same tenant and customer, in the same currency and rate as that invoice.
- Lock the invoice (`SELECT … FOR UPDATE`), sum the issued credits per original line, and reject when the new credit would exceed that line's net, VAT or quantity → 409 `CREDIT_EXCEEDS_INVOICE` (or the project's business-rule status) with what is still creditable (`backend/data/concurrency.md`).
- VAT uses the original line's `VatRateBps`, never today's rate; the line's VAT is computed by the same rounding rule as the invoice, and the last credit of a line takes exactly what remains so credits sum to the original.
- An issued credit note is immutable like an invoice; a mistake is corrected by a debit note or a new invoice, never by editing.
- Amounts validated at the edge: positive integers in minor units, quantity positive and not above the line → 400/409 as above.

### Standard — adds

- Credit types: `Quantity` (goods returned, quantity × original unit net), `Price` (amount reduction on a line), `Full` (all remaining amounts). A price credit keeps quantity 0.
- Posting: debit Sales (or `SalesReturns` by mapping), debit `VatOutput`, credit Receivables with the customer as party, dated `IssueDate`; posted in the same transaction as issue (`domains/accounting/general-ledger.md`). Stock return is a separate stock movement (`domains/inventory/stock-ledger.md`).
- Settlement: the credit is allocated to the original invoice's open amount first, then, per the user's choice, to other open invoices or refunded (`domains/accounting/accounts-receivable.md`, `domains/billing/refunds.md`). An unallocated credit stays as a customer credit balance.
- Order of discounts: a credit on a discounted line uses the line's net after discount (`backend/data/money.md`), so the credit never returns more than was charged.
- Reports: sales and VAT reports net credits in the period of the credit note's date, not the invoice's; the original period is never restated (`domains/accounting/period-close.md`).
- Numbering: a separate gapless series per tenant and year assigned at issue.

### Advanced — adds

- E-invoice: credit notes are submitted only after the original is valid at the authority and reference its authority UUID (`domains/accounting/e-invoice-egypt.md`).
- Credit notes without a source invoice (goodwill) only if the owner enables it, with a role and a reason, posted to a mapped expense or revenue-reduction account.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Invoice 1,140.00 (1,000.00 + 14%), credit 500.00 net | Credit VAT 70.00, gross 570.00; creditable left 500.00 net, 70.00 VAT |
| Second credit for 600.00 net on the same invoice | 409 `CREDIT_EXCEEDS_INVOICE`, `Remaining` 500.00 net |
| 1,000.00 line (VAT 140.00) credited 333.33, 333.33, then the rest | Third credit is 333.34 net, the whole remainder, so it takes exactly the remaining VAT (46.66 after 46.67 + 46.67); nets sum to 1,000.00 and VAT to 140.00 |
| Return 2 of 3 units on a line, then 2 more | Second → 409: only 1 unit remains |
| Credit on an invoice already fully paid | Credit becomes a customer credit balance or a refund; the invoice's paid state stays |
| Credit note dated in April for a March invoice, March closed | Posted in April; March reports unchanged; April sales and VAT reduced |
| VAT rate changed since the invoice | Credit uses the invoice line's rate |
| Credit against an invoice of another customer or tenant | 404 for another tenant; 422 for another customer |
| Old rows: invoices without line ids | Credit allowed only as a `Price` credit on the whole invoice up to its remaining gross |
| Data at 100×: invoice with 5k lines and many credits | Remaining per line from one grouped query over `CreditNoteLines` indexed by `InvoiceLineId` |
| One request lists the same invoice line twice (600.00 + 600.00 on a 1,000.00 line) | `400 VALIDATION_FAILED` (`Code: "duplicate"`); each line is checked against its remainder once, so duplicates are refused before any check |
| Twice / parallel: two clerks credit the last 500.00 at once | The invoice row lock serialises them; one issues, the other gets 409 |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function IssueCredit(Tx: TTx, TenantId: string, InvoiceId: string, Lines: { InvoiceLineId: string; NetMinor: bigint }[]) {
  const [Invoice] = await Tx.select().from(Invoices)
    .where(and(eq(Invoices.TenantId, TenantId), eq(Invoices.Id, InvoiceId), eq(Invoices.Status, "issued"))).for("update")
  if (!Invoice) throw new AppError("INVOICE_NOT_FOUND", 404)
  if (Lines.length === 0 || Lines.length > 1000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "out_of_range" }])
  const Ids = Lines.map((L) => L.InvoiceLineId)
  if (new Set(Ids).size !== Ids.length) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "duplicate" }])
  const Remaining = await Tx.execute<{ Id: string; NetLeft: string; VatLeft: string; VatRateBps: string }>(sql`
    SELECT IL."Id", IL."NetMinor" - COALESCE(SUM(CL."NetMinor"), 0) AS "NetLeft",
      IL."VatMinor" - COALESCE(SUM(CL."VatMinor"), 0) AS "VatLeft", IL."VatRateBps"
    FROM "InvoiceLines" IL
    LEFT JOIN "CreditNoteLines" CL ON CL."InvoiceLineId" = IL."Id"
      AND EXISTS (SELECT 1 FROM "CreditNotes" CN WHERE CN."Id" = CL."CreditNoteId" AND CN."Status" = 'issued')
    WHERE IL."TenantId" = ${TenantId} AND IL."InvoiceId" = ${InvoiceId} AND IL."Id" IN ${Ids}
    GROUP BY IL."Id"`)
  const Left = new Map(Remaining.map((R) => [R.Id, R]))
  return Lines.map((L) => {
    const R = Left.get(L.InvoiceLineId)
    if (!R || L.NetMinor <= 0n || L.NetMinor > BigInt(R.NetLeft)) throw new AppError("CREDIT_EXCEEDS_INVOICE", 409, { InvoiceLineId: L.InvoiceLineId, NetLeft: R?.NetLeft ?? "0" })
    const Vat = L.NetMinor === BigInt(R.NetLeft) ? BigInt(R.VatLeft) : (L.NetMinor * BigInt(R.VatRateBps) + 5_000n) / 10_000n
    return { InvoiceLineId: L.InvoiceLineId, NetMinor: L.NetMinor, VatMinor: Vat, GrossMinor: L.NetMinor + Vat }
  })
}
```

The caller inserts the credit note and lines, assigns its number and posts its entry in the same transaction, so the lock covers the check and the write.

## Verify

- [ ] `[M]` Credits summing above the invoice are rejected, including two parallel requests.
- [ ] `[M]` Credits that fully reverse a line sum exactly to its net and VAT.
- [ ] `[S]` A credit dated in an open month leaves a closed month's VAT report unchanged.
- [ ] `[S]` Customer balance after credit equals invoice gross − payments − credits.
- [ ] `[A]` A credit note for an invoice not yet valid at the authority waits.

## Pitfalls

- **Negative invoice instead of a credit note document** → no link to the original, limit unchecked → own document with line links.
- **VAT recomputed at today's rate** → VAT return mismatch → original line's rate.
- **Checking the limit without locking the invoice** → two credits both pass → lock, then sum.

## Related

`domains/billing/vat-egypt.md` · `domains/billing/refunds.md` · `domains/accounting/accounts-receivable.md` · `domains/accounting/e-invoice-egypt.md` · `backend/data/money.md` · `backend/data/concurrency.md`
