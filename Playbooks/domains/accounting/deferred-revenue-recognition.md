# Deferred revenue recognition

- **Situation:** "ايرادات مقدمة / مؤجلة", yearly subscriptions or maintenance contracts paid upfront, recognising revenue month by month, courses or memberships sold before they are delivered, a customer cancels mid-year with or without a refund, "the whole yearly invoice shows as revenue in January".
- **Skip when:** every sale is delivered at the moment of invoicing (shop sales), or the owner keeps cash-basis books by choice; billing mechanics (renewals, proration, dunning) are `domains/billing/`.
- **Decision:** an invoice line for a service delivered over time credits `DeferredRevenue` (VAT is still computed and posted on the invoice), and a recognition schedule generated once at issue (one row per fiscal period, integer amounts summing exactly to the line's net) releases it to revenue through an idempotent periodic run; a cancellation or credit note settles the unrecognised remainder first and cancels future rows, and recognised revenue for a closed period never changes. Recognition method, the obligations in a bundle and the forfeit rule the accountant confirms win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Yearly plans invoiced upfront, straight-line monthly recognition |
| Standard | Daily proration over service periods, cancellations and credit notes, reconciliation, close checks |
| Advanced | Bundles split into obligations by standalone price, milestone or usage-based recognition, contract modifications |

## Rules

### Minimum — always, never cut

- Invoice lines carry `ServiceStart` and `ServiceEnd`; a line with a service period longer than one period posts its net to `DeferredRevenue`, not revenue (VAT output and the receivable post as usual, `domains/billing/vat-egypt.md`).
- `RevenueSchedules (Id, TenantId, InvoiceLineId, RevenueAccountId, CostCentreId, TotalMinor, RecognisedMinor, Start, End, Method, Status, Version)` unique per invoice line, and `RevenueScheduleLines (Id, TenantId, ScheduleId, PeriodId, PeriodEnd, AmountMinor, Status, RunId)` unique `(TenantId, ScheduleId, PeriodId)`; created in the invoice's issue transaction.
- Lines are generated once and sum exactly to `TotalMinor` (floor each, remainder on the last; `backend/data/money.md`); never recomputed from today's price.
- Recognition runs claim due lines (`SET "RunId" = $run, "Status" = 'Recognised' WHERE "Status" = 'Due' AND "RunId" IS NULL`) and post one entry per batch, debit `DeferredRevenue`, credit revenue per account and cost centre, dated the period's last day, `SourceType = 'RevenueRun'` (same claim pattern as `domains/accounting/prepayments-accruals.md`); a line can be claimed once.
- Only issued invoices create schedules; drafts and pro-forma invoices never do.
- Deferred revenue is non-monetary: a USD invoice's deferred balance is recognised at the invoice's own rate and never revalued (`domains/accounting/fx-revaluation.md`).
- Tenant filter on every query; a schedule id of another tenant → 404.

### Standard — adds

- Method `Daily` (default): each period's share by days of the service period inside it; `Monthly` only when the service runs in whole calendar months.
- A credit note against a deferred line (`domains/accounting/credit-notes.md`) debits `DeferredRevenue` up to the unrecognised remainder and revenue for any excess, and moves the future rows from `Due` to `Cancelled` (or re-spreads the new remainder when the service continues at a lower price).
- Cancellation without refund when no further service is owed: the unrecognised remainder is recognised on the cancellation date; with a refund: the credit note above. The choice follows the contract, confirmed by the accountant.
- Pause or extension: future rows cancelled and the remainder re-spread over the new end date as a new schedule version; recognised rows untouched.
- Payments received before an invoice exists are customer advances (a liability), not deferred revenue on a schedule (`domains/accounting/payment-allocation.md`).
- Reconciliation: `DeferredRevenue` balance = sum of `Due` lines of active schedules; a difference alerts.
- Close check: no `Due` line for the period unposted (`domains/accounting/period-close.md`).
- Revenue reports read the ledger; subscription metrics (MRR) are separate and never fed back into the books.

### Advanced — adds

- Bundles (software plus setup plus support): the invoice total is allocated to obligations by standalone selling price, remainder on the last; each obligation gets its own schedule or point-in-time recognition, per the accountant's reading of the revenue standard.
- Milestone or usage recognition: rows released by events (milestone accepted, units used) with a unique event key, capped at the obligation's total.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Yearly plan 12,000.00 + 14% VAT invoiced 1 January | Receivable 13,680.00, VAT output 1,680.00, `DeferredRevenue` 12,000.00; 1,000.00 recognised at each month end (`Monthly`) |
| Plan for 15 March–14 March next year, `Daily` | March recognises 12,000.00 × 17 ÷ 365 = 558.90; the last row takes the remainder |
| Customer cancels on 30 June with a refund of the unused half | Credit note debits `DeferredRevenue` 6,000.00 and VAT 840.00; July–December rows `Cancelled` |
| Customer cancels on 30 June, contract says no refund and no further service | Remaining 6,000.00 recognised on 30 June; future rows `Cancelled` |
| USD plan invoiced at 48.00, rate later 50.00 | Recognised at 48.00 every month; no revaluation of the deferred balance |
| Recognition for March not run when closing March | 409 `PERIOD_CLOSE_BLOCKED` listing the schedules |
| Old rows: yearly invoices issued before go-live and fully booked as revenue | Opening `DeferredRevenue` for the unexpired part (with the accountant), schedules for the remaining months from go-live; past revenue untouched |
| Data at 100×: 250k active schedules at month end | Lines claimed 1,000 per transaction on a partial index `(TenantId, PeriodId) WHERE "Status" = 'Due' AND "RunId" IS NULL`; one entry per batch merged per account and cost centre |
| Credit note naming another tenant's invoice line, or a service end before its start | 404 `INVOICE_LINE_NOT_FOUND`; 400 `VALIDATION_FAILED` |
| Twice / parallel: the month-end run starts on two workers | `FOR UPDATE SKIP LOCKED` claims: each line goes to one run; total recognised equals the due total |
| Twice / parallel: a credit note and the recognition run touch the same schedule | Both update the same line rows; whichever locks a line first wins, the other re-checks `Status = 'Due' AND "RunId" IS NULL` after the wait and skips it; no amount is released twice |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SettleUnrecognised(Tx: TTx, TenantId: string, ScheduleId: string, CreditNetMinor: bigint, OnDate: string, CreditNoteId: string) {
  const [S] = await Tx.select().from(RevenueSchedules)
    .where(and(eq(RevenueSchedules.TenantId, TenantId), eq(RevenueSchedules.Id, ScheduleId))).for("update")
  if (!S) throw new AppError("SCHEDULE_NOT_FOUND", 404)
  const Cancelled = await Tx.update(RevenueScheduleLines).set({ Status: "Cancelled" })
    .where(and(eq(RevenueScheduleLines.TenantId, TenantId), eq(RevenueScheduleLines.ScheduleId, ScheduleId),
      eq(RevenueScheduleLines.Status, "Due"), isNull(RevenueScheduleLines.RunId)))
    .returning({ AmountMinor: RevenueScheduleLines.AmountMinor })
  const Unrecognised = Cancelled.reduce((T, L) => T + L.AmountMinor, 0n)
  const FromDeferred = CreditNetMinor < Unrecognised ? CreditNetMinor : Unrecognised
  const ToRecogniseNow = Unrecognised - FromDeferred
  await Tx.update(RevenueSchedules).set({ Status: "Settled", RecognisedMinor: sql`${RevenueSchedules.RecognisedMinor} + ${ToRecogniseNow}`, Version: sql`${RevenueSchedules.Version} + 1` })
    .where(and(eq(RevenueSchedules.TenantId, TenantId), eq(RevenueSchedules.Id, ScheduleId)))
  return { DebitDeferredMinor: FromDeferred, DebitRevenueMinor: CreditNetMinor - FromDeferred, RecogniseNowMinor: ToRecogniseNow, CreditNoteId, OnDate }
}
```

The credit note's posting uses the returned split: debit `DeferredRevenue` by `DebitDeferredMinor`, debit revenue by `DebitRevenueMinor`, debit VAT output, credit Receivables; when the contract forfeits the rest (`RecogniseNowMinor > 0`), the same entry also debits `DeferredRevenue` and credits revenue for it. A remainder that should continue at a lower price is re-spread as a new schedule version instead of `Settled`. Lines already claimed by a run (`RunId` set) are not touched, so the schedule lock plus the `RunId IS NULL` condition keeps the run and the credit note from releasing the same amount twice.

## Verify

- [ ] `[M]` For every schedule, lines sum to the line's net (property test over random periods).
- [ ] `[M]` The month-end run twice, or on two workers, recognises each line once.
- [ ] `[S]` `DeferredRevenue` balance equals the sum of `Due` lines after every run and credit note.
- [ ] `[S]` A full refund on day one leaves revenue zero and `DeferredRevenue` zero for that invoice.
- [ ] `[A]` A bundle's obligations sum exactly to the invoice net.

## Pitfalls

- **Crediting revenue at invoice and "deferring" in a report** → books and tax returns disagree with the report → post to `DeferredRevenue`.
- **Deferring the VAT too** → VAT declared late → VAT posts on the invoice.
- **Revaluing a USD deferred balance** → fake FX gains on a non-monetary item → historical rate.

## Related

`domains/accounting/prepayments-accruals.md` · `domains/accounting/credit-notes.md` · `domains/billing/subscriptions.md` · `domains/billing/proration.md` · `domains/accounting/period-close.md` · `backend/data/money.md`
