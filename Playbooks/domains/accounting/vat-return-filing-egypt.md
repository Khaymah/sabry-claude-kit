# VAT return filing (Egypt)

- **Situation:** "اقرار ضريبة القيمة المضافة", the monthly VAT return, output VAT minus input VAT, carrying a credit to next month, the settlement entry and the payment, a supplier invoice found after the month was filed, amending a filed return, "the return doesn't match the VAT accounts", "the input VAT isn't on the e-invoice portal".
- **Skip when:** the tenant is not VAT-registered, or the accountant prepares the return outside the system from exported reports. Tax computation per invoice line is `domains/billing/vat-egypt.md`; withholding returns are `domains/accounting/withholding-tax-egypt.md`. This is engineering guidance, not tax advice.
- **Decision:** a VAT return is a stored, versioned document per tenant and tax period built from the issued tax documents (invoices, credit and debit notes, e-receipts, supplier tax invoices, customs import entries) by their tax date, proven equal to the movement of the VAT ledger accounts for the period, and frozen with its document list once filed; filing posts one settlement entry moving the period's output and input VAT to VAT payable or a carried-forward credit, a filed return is never changed (late documents go to a later return or an amendment the accountant chooses), and the filed period is locked for VAT-relevant postings. Deadlines, deductibility rules, form lines and rates are dated configuration confirmed by the owner's accountant, never constants.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Monthly return totals from our own invoices and supplier bills, settlement entry, filed lock |
| Standard | Return lines by tax type and rate, carried-forward credit, late documents, reconciliation to ledger and to the e-invoice portal |
| Advanced | Amended returns, imported services self-assessed, non-deductible categories, several companies |

## Rules

### Minimum — always, never cut

- `VatReturns (Id, TenantId, PeriodStart, PeriodEnd, Version, Status, OutputMinor, InputMinor, CreditBroughtForwardMinor, NetPayableMinor, CreditCarriedForwardMinor, PreparedBy, FilingReference, FiledAt, FiledBy, SupersedesId, EntryId)` with one partial unique index `(TenantId, PeriodStart) WHERE "Status" = 'Prepared'`, another `WHERE "Status" = 'Filed'`, unique `(TenantId, PeriodStart, Version)`, and `CHECK` that `NetPayableMinor − CreditCarriedForwardMinor = OutputMinor − InputMinor − CreditBroughtForwardMinor`, both non-negative and at most one of them non-zero.
- `VatReturnDocuments (TenantId, ReturnId, DocumentType, DocumentId, TaxDate, NetMinor, VatMinor, Line, Superseded)` snapshot of every document counted, written in the filing transaction; a document id can be in only one live filed return (unique `(TenantId, DocumentType, DocumentId) WHERE "Superseded" = false`).
- Tax date = the document's issue date in `Africa/Cairo` (`backend/data/time-zones.md`), never the UTC timestamp or the posting date.
- A return counts the documents with a tax date in the period plus late documents with an earlier tax date that were posted in this period and are in no live filed return. Output VAT: issued invoices and debit notes minus credit notes; input VAT: supplier tax invoices that carry the supplier's tax registration number and VAT paid on import customs entries, only for categories configured as deductible.
- Proof before filing: return output = movement of `VatOutput`, return input = movement of `VatInput` for the period, excluding settlement entries; any difference → 409 `VAT_RETURN_UNRECONCILED` with the documents and entries that explain it.
- Filing posts one entry dated the filing day (an open period; the month itself is usually closed by then): debit `VatOutput` (output), credit `VatInput` (input), credit `VatPayable` (net payable) or debit `VatCredit` (net credit), with the brought-forward credit cleared from `VatCredit`; `SourceType = 'VatReturn'`, `SourceId` = return id.
- Rates, form line mapping, the filing deadline and the late-payment rate are dated rows (`TaxRates`, `VatReturnRules`) confirmed by the accountant; e.g. "monthly, due within the month after the period" is a row with `EffectiveFrom`, not code.
- Tenant filter on every query; a return id of another tenant → 404.

### Standard — adds

- Return lines grouped by tax type and rate (standard VAT, table tax where it applies, zero-rated exports, exempt supplies), from a mapping of item tax codes to form lines kept in configuration.
- Credit carried forward: next month's return reads `CreditCarriedForwardMinor` of the latest filed return of the previous period as its `CreditBroughtForwardMinor`; it never re-derives it.
- Filed lock: a filed period blocks any posting that touches VAT accounts or VAT-bearing documents dated in it, stronger than a normal reopen (`domains/accounting/period-close.md`); other GL adjustments may still go in when the period is open.
- Late documents (a supplier invoice found after filing, a customer credit note dated last month): included in the next return as a prior-period line with its original tax date, or in an amended return; the accountant chooses per document; never added to the filed return.
- Input VAT from received e-invoices is matched to the documents listed on the e-invoice portal (`domains/accounting/e-invoice-egypt.md`); bills whose e-invoice is missing, invalid or cancelled are excluded from input and listed.
- Payment: debit `VatPayable`, credit Bank with an idempotency key; the payment reference is stored on the return.
- Preparing and filing are separate roles; filing records `FiledBy`, the portal reference and the uploaded acknowledgement, audited (`backend/data/audit-log.md`).

### Advanced — adds

- Amendment: a new version `Prepared` with `SupersedesId`; filing it marks the earlier version and its document rows `Superseded` in the same transaction (both stay stored) and posts only the difference entry.
- Imported services from non-residents: self-assessed output and input per the accountant's rules, both lines on the return.
- Several companies file separately; each company's return reads only its own documents and accounts.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Invoice issued 31 March 23:30 Cairo (21:30 UTC) | Counts in March; a return that buckets by UTC date is a bug |
| Output 140,000.00, input 90,000.00, credit brought forward 20,000.00 | Net payable 30,000.00; carried forward 0 |
| Output 50,000.00, input 80,000.00 | Net payable 0; credit carried forward 30,000.00 to April |
| Supplier invoice dated 20 March entered on 12 April after March was filed | Not in March; offered for April's return as a prior-period line, or an amendment if the accountant chooses |
| Credit note in April for a February invoice | Reduces April's output; February's filed return unchanged |
| Bill with VAT but no supplier tax registration number | Excluded from input VAT and listed; the VAT stays in a non-deductible expense per policy |
| Ledger `VatOutput` movement differs from documents by 1,400.00 (manual entry on the VAT account) | 409 `VAT_RETURN_UNRECONCILED` listing the manual entry |
| Old rows: months filed in the old system before go-live | Imported as `Filed` returns with totals only and the carried-forward credit, so the first new return starts from it |
| Data at 100×: 1.5M invoice lines and 200k bills in a month | Totals by one grouped query per document type on `(TenantId, TaxDate)`; the document snapshot written with `INSERT … SELECT`; nothing loops per document |
| Return id of another tenant, a period that is not a whole month, or a 2-year range | 404 `VAT_RETURN_NOT_FOUND`; 400 `VALIDATION_FAILED` for the period |
| Twice / parallel: two accountants prepare March at once | Partial unique index: one `Prepared` return; the other gets 409 `VAT_RETURN_EXISTS` |
| Twice / parallel: "file" clicked twice | Conditional `Prepared` → `Filed` update: one settlement entry; the second gets 409 `VAT_RETURN_STATE_CONFLICT` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function FileVatReturn(Tx: TTx, TenantId: string, ReturnId: string, UserId: string, FilingReference: string, FiledOn: string) {
  const [R] = await Tx.update(VatReturns).set({ Status: "Filed", FiledAt: new Date(), FiledBy: UserId, FilingReference })
    .where(and(eq(VatReturns.TenantId, TenantId), eq(VatReturns.Id, ReturnId), eq(VatReturns.Status, "Prepared"), ne(VatReturns.PreparedBy, UserId)))
    .returning()
  if (!R) throw new AppError("VAT_RETURN_STATE_CONFLICT", 409)
  const Proof = await VatLedgerMovement(Tx, TenantId, R.PeriodStart, R.PeriodEnd)
  if (Proof.OutputMinor !== R.OutputMinor || Proof.InputMinor !== R.InputMinor) throw new AppError("VAT_RETURN_UNRECONCILED", 409, { Ledger: Proof })
  const M = await MappedAccounts(Tx, TenantId, ["VatOutput", "VatInput", "VatPayable", "VatCredit"])
  const Lines = [
    ...(R.OutputMinor > 0n ? [{ AccountId: M.VatOutput, DebitMinor: R.OutputMinor, CreditMinor: 0n }] : []),
    ...(R.InputMinor > 0n ? [{ AccountId: M.VatInput, DebitMinor: 0n, CreditMinor: R.InputMinor }] : []),
    ...(R.CreditBroughtForwardMinor > 0n ? [{ AccountId: M.VatCredit, DebitMinor: 0n, CreditMinor: R.CreditBroughtForwardMinor }] : []),
    ...(R.NetPayableMinor > 0n ? [{ AccountId: M.VatPayable, DebitMinor: 0n, CreditMinor: R.NetPayableMinor }] : []),
    ...(R.CreditCarriedForwardMinor > 0n ? [{ AccountId: M.VatCredit, DebitMinor: R.CreditCarriedForwardMinor, CreditMinor: 0n }] : []),
  ]
  if (Lines.length >= 2) {
    const { EntryId } = await PostDocument(Tx, TenantId, { Type: "VatReturn", Id: R.Id, Purpose: "Settle", Date: FiledOn }, Lines)
    await Tx.update(VatReturns).set({ EntryId }).where(and(eq(VatReturns.TenantId, TenantId), eq(VatReturns.Id, R.Id)))
  }
  await LockVatPeriod(Tx, TenantId, R.PeriodStart, R.PeriodEnd)
  await WriteAudit(Tx, { TenantId, ActorId: UserId, Action: "VatReturnFile", EntityType: "VatReturn", EntityId: R.Id, Changes: null })
}
```

The `CHECK` on the return guarantees the five lines balance (the indexes and the `CHECK` were run on PostgreSQL 16, including filing an amendment over a filed version). `FiledOn` is today's date in `Africa/Cairo`. `MappedAccounts` reads `AccountMappings` for the roles with the tenant filter and throws 422 `ACCOUNT_MAPPING_MISSING`. `VatLedgerMovement` sums the period's posted lines on the two VAT accounts excluding `SourceType = 'VatReturn'`, in the same transaction. `LockVatPeriod` sets the filed-VAT lock on the period rows (`domains/accounting/period-close.md` Advanced), which the posting service checks for VAT-bearing documents. `FilingReference` is validated at the edge (at most 64 characters); the preparer cannot file.

## Verify

- [ ] `[M]` For a test month, return output and input equal the VAT ledger movement, and after the settlement entry the `VatOutput` and `VatInput` balances hold only movements of months not yet filed.
- [ ] `[M]` A VAT-bearing document dated in a filed month is rejected through every path.
- [ ] `[S]` April's brought-forward credit equals March's carried-forward credit exactly.
- [ ] `[S]` A bill without a valid e-invoice on the portal is excluded from input and listed.
- [ ] `[A]` An amendment keeps the filed version and posts only the difference.

## Pitfalls

- **Return totals from the VAT accounts alone** → manual entries and misposted documents go to the authority → build from documents, prove against the ledger.
- **Adding a late supplier invoice to the filed month** → our figures no longer match what was filed → next return or amendment.
- **Bucketing by UTC timestamps** → late-evening invoices on the last day fall in the wrong month → tax date in `Africa/Cairo`.

## Related

`domains/billing/vat-egypt.md` · `domains/accounting/e-invoice-egypt.md` · `domains/accounting/e-receipt-egypt.md` · `domains/accounting/period-close.md` · `domains/accounting/credit-notes.md` · `domains/accounting/withholding-tax-egypt.md`
