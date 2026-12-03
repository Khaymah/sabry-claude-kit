# Invoicing an accepted quote (deposits and milestones)

- **Situation:** "حوّل عرض السعر لفاتورة", a project or service sold by quote and billed in parts: 30% advance on signing and 70% on delivery, three milestone invoices, a proforma the customer's finance team needs before paying, a change order after the first invoice, "we invoiced more than the quote", the customer cancels after paying the deposit.
- **Skip when:** the quote converts to a shop order that is invoiced on payment or delivery (`domains/crm/quotes-approvals.md` conversion, then `domains/commerce/order-invoices.md`); construction progress claims certified by an engineer (`domains/construction/progress-invoices-certificates.md`); splitting one existing invoice into installments (`domains/billing/invoice-splits.md`).
- **Decision:** the accepted quote version is the contract value, and invoices against it come from a billing schedule (`QuoteBillingSteps`: deposit, milestones, final, shares in basis points summing to 10,000) whose step amounts are computed on the server from the accepted net, with the remainder on the last step; each step is invoiced once (step status plus the quote row locked), and the net invoiced per quote can never exceed the accepted net. A proforma is not a tax invoice and takes no tax number. Shares, triggers, the advance-invoice treatment and codes are defaults when the project has none; the owner's contract terms and the accountant's VAT treatment win, while the cap, one invoice per step and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One invoice per accepted quote, copied from the version's lines |
| Standard | Deposit and milestone schedules, proformas, change orders, cancellation after a deposit |
| Advanced | Retention held per invoice, schedules in a foreign currency, partial delivery invoiced by line quantities |

## Rules

### Minimum — always, never cut

- Only a version with `Status = 'accepted'` can be invoiced → else `409 QUOTE_NOT_ACCEPTED`. Amounts come from that version's stored lines, never today's catalog (`domains/crm/quotes-approvals.md`).
- The quote row is locked (`SELECT … FOR UPDATE`, tenant-filtered) before any amount is decided; `Quotes.InvoicedNetMinor` changes only in the same transaction, and `InvoicedNetMinor + StepNet > AcceptedNetMinor` → `409 QUOTE_OVERBILLED`.
- Each step is invoiced once: conditional `UPDATE … SET "Status" = 'Invoiced' WHERE "Status" = 'Pending'`; a repeat call returns the existing invoice id.
- The invoice is an ordinary draft then issued invoice with `QuoteId` and `QuoteStepNo`, VAT per line (`domains/billing/vat-egypt.md`), number from `NextNumber` taken last at issue.
- A quote id from another tenant → `404 QUOTE_NOT_FOUND`; a client-sent amount for a step is ignored.

### Standard — adds

- Schedule rows `(QuoteId, StepNo, Kind, ShareBps, Trigger, Status, InvoiceId)` unique `(TenantId, QuoteId, StepNo)`; shares are integers summing to exactly 10,000, validated on save → `400 VALIDATION_FAILED`. Triggers: `OnAcceptance`, `OnMilestone` (staff marks done), `OnDate` (Cairo date).
- Step net = `AcceptedNet × ShareBps / 10,000` floored; the last pending step takes `AcceptedNet − InvoicedNet`, so the parts add up exactly (`backend/data/money.md`).
- Default invoice shape: one line per VAT rate group of the version, labelled with the step and quote number; a customer or e-invoice that needs item-level lines gets each line's share by the same allocation. Confirm the item codes for milestone lines with the accountant (`domains/accounting/e-invoice-egypt.md`).
- Advance (deposit) treatment is one tenant setting the accountant confirms: either each step is its own share (default), or the deposit is invoiced and the final invoice shows the full value with a "less advance" line referencing the deposit invoice at the deposit's VAT rate.
- Proformas: `PRO-` series from `NextNumber(Tx, TenantId, "Proforma", Year)`, no VAT posting, no receivable, never counted as invoiced; paying a proforma creates the real invoice for its step.
- Change order = a new accepted version (re-approved per `quotes-approvals.md`); pending steps then take their share of the new net and the last pending step takes `NewNet − InvoicedNet`; already issued invoices never change. If `NewNet < InvoicedNet` → `409 QUOTE_TOTAL_BELOW_INVOICED` until a credit note reduces `InvoicedNetMinor` (`domains/accounting/credit-notes.md`).
- Cancellation after a paid deposit follows the contract: keep it, credit-note and refund it (`domains/billing/refunds.md`), or credit the balance (`domains/billing/customer-credit-balance.md`); pending steps become `Cancelled`.

### Advanced — adds

- Retention (e.g. 5% held until handover) is a deduction line per invoice tracked to its release invoice (`domains/construction/retention-bonds.md`).
- Delivery-based invoicing by line quantity keeps cumulative invoiced quantity per quote line ≤ the quoted quantity.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Accepted net 100,000.00, schedule 30% / 70% | Invoices of 30,000.00 and 70,000.00 net |
| Three equal steps (3,333 / 3,333 / 3,334 bps) on 100,000.00 | 33,330.00, 33,330.00, then 33,340.00 as the remainder |
| Staff invoices the 70% final step before the 30% deposit | Final step bills its own 70,000.00; the deposit, now the only pending step, takes the remaining 30,000.00 |
| Staff tries to invoice a step whose version was superseded and not yet re-accepted | `409 QUOTE_NOT_ACCEPTED` |
| Change order raises the net to 120,000.00 after 30,000.00 was invoiced | Pending 70% step re-based to 90,000.00; the deposit invoice is untouched |
| Change order lowers the net to 20,000.00 after 30,000.00 was invoiced | `409 QUOTE_TOTAL_BELOW_INVOICED`; a 10,000.00 credit note first |
| VAT rate changes between deposit and final | Each invoice uses the rate in force at its own tax date; a "less advance" line uses the deposit's rate |
| Customer cancels after paying the 30% deposit | Pending steps `Cancelled`; deposit kept or credit-noted and refunded per contract; never deleted |
| Quote id from another tenant, or a schedule with shares summing to 9,999 | `404 QUOTE_NOT_FOUND` / `400 VALIDATION_FAILED` |
| Old quotes converted before schedules existed | Backfilled with one `Final` step of 10,000 bps and `InvoicedNetMinor` from their existing invoices |
| Data at 100×: a quote with 2,000 lines invoiced by item | Lines built with one `INSERT … SELECT` from the version's lines; never one insert per line |
| Twice / parallel: the `OnDate` job and staff invoice the same step | Quote row lock, then the step's status: one invoice; the second call returns the first's invoice id |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function InvoiceQuoteStep(Tx: TTx, TenantId: string, QuoteId: string, StepNo: number) {
  const [Quote] = await Tx.select().from(Quotes).where(and(eq(Quotes.Id, QuoteId), eq(Quotes.TenantId, TenantId))).for("update")
  if (!Quote) throw new AppError("QUOTE_NOT_FOUND", 404)
  const [Version] = await Tx.select().from(QuoteVersions)
    .where(and(eq(QuoteVersions.QuoteId, QuoteId), eq(QuoteVersions.TenantId, TenantId), eq(QuoteVersions.Version, Quote.CurrentVersion)))
  if (!Version || Version.Status !== "accepted") throw new AppError("QUOTE_NOT_ACCEPTED", 409)
  const Steps = await Tx.select().from(QuoteBillingSteps)
    .where(and(eq(QuoteBillingSteps.QuoteId, QuoteId), eq(QuoteBillingSteps.TenantId, TenantId))).orderBy(QuoteBillingSteps.StepNo)
  const Step = Steps.find((S) => S.StepNo === StepNo)
  if (!Step) throw new AppError("QUOTE_STEP_NOT_FOUND", 404)
  if (Step.Status === "Invoiced") return Step.InvoiceId
  if (Step.Status !== "Pending") throw new AppError("QUOTE_STEP_NOT_PENDING", 409)
  const IsLastPending = Steps.every((S) => S.Status !== "Pending" || S.StepNo === StepNo)
  const AcceptedNet = Version.SubtotalMinor - Version.DiscountMinor
  const Remaining = AcceptedNet - Quote.InvoicedNetMinor
  const StepNet = IsLastPending ? Remaining : (AcceptedNet * BigInt(Step.ShareBps)) / 10_000n
  if (StepNet <= 0n || StepNet > Remaining) throw new AppError("QUOTE_OVERBILLED", 409)
  const InvoiceId = await CreateDraftInvoiceForStep(Tx, TenantId, Quote, Version, Step.StepNo, StepNet)
  await Tx.update(QuoteBillingSteps).set({ Status: "Invoiced", InvoiceId })
    .where(and(eq(QuoteBillingSteps.Id, Step.Id), eq(QuoteBillingSteps.TenantId, TenantId), eq(QuoteBillingSteps.Status, "Pending")))
  await Tx.update(Quotes).set({ InvoicedNetMinor: sql`${Quotes.InvoicedNetMinor} + ${StepNet}` })
    .where(and(eq(Quotes.Id, QuoteId), eq(Quotes.TenantId, TenantId)))
  return InvoiceId
}
```

The accepted net is the version's `SubtotalMinor − DiscountMinor` (`domains/crm/quotes-approvals.md`). Only the one step left `Pending` takes the remainder, so invoicing the final step before an earlier one bills its share, not the whole rest. `CreateDraftInvoiceForStep` writes the draft with `QuoteId` and `QuoteStepNo` and splits `StepNet` across the version's VAT rate groups with the remainder on the last; issuing later takes the number and computes VAT per line. A credit note against a step invoice reduces `InvoicedNetMinor` in its own transaction under the same quote lock.

## Verify

- [ ] `[M]` Invoicing every step of a 30/70 schedule sums to the accepted net exactly; one more invoice returns `409 QUOTE_OVERBILLED`.
- [ ] `[M]` Ten parallel calls for one step create one invoice.
- [ ] `[S]` A change order re-bases only pending steps; a lower total than invoiced returns `409` until a credit note.
- [ ] `[S]` A proforma takes a `PRO-` number and does not appear in receivables or VAT reports.
- [ ] `[S]` Another tenant's quote id returns `404`.

## Pitfalls

- **Invoicing from today's product prices** → the invoice differs from what the customer accepted → the accepted version's lines.
- **Rounding every step half-up** → the steps total one piastre more than the quote → floor, remainder on the last step.
- **Proforma numbered from the tax invoice counter** → gaps and a "missing" invoice for the authority → its own series.
- **Editing an issued deposit invoice after a change order** → books and e-invoice disagree → re-base pending steps, credit notes for the rest.

## Related

`domains/crm/quotes-approvals.md` · `domains/billing/vat-egypt.md` · `domains/accounting/credit-notes.md` · `domains/accounting/accounts-receivable.md` · `domains/construction/progress-invoices-certificates.md` · `backend/data/ids-and-numbers.md`
