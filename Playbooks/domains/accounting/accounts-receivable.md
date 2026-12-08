# Accounts receivable

- **Situation:** customer balances, open invoices, "حساب العميل", partial payments, one payment for several invoices, allocating payments and credit notes, customer credit balance, aging report ("اعمار الديون"), post-dated cheques, bounced cheque.
- **Skip when:** every sale is paid in full at checkout and there is never a customer balance (pure B2C e-commerce); the payment playbooks cover it.
- **Decision:** receivables are open items: each issued invoice has an open amount = gross − its allocations, and money in (payments, credit notes) is applied only through append-only `Allocations` rows written with the invoice and the payment locked; nothing stores a mutable "paid amount" that can drift. Aging is computed as of a date from due dates and allocations dated on or before it. Bucket boundaries, allocation order and status codes the owner or project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Invoices with partial payments against a single invoice |
| Standard | Payments and credits across several invoices, unallocated credit, aging, statements |
| Advanced | Post-dated cheques, collections workflow, credit limits, foreign-currency customers |

## Rules

### Minimum — always, never cut

- `Allocations (Id, TenantId, SourceType, SourceId, InvoiceId, AmountMinor, AllocationDate, ReversesAllocationId)`; `AmountMinor > 0` except reversal rows; a cached `OpenMinor` on the invoice, if kept, changes only in the same transaction by a relative update with `CHECK ("OpenMinor" >= 0)`.
- Allocate with the source and the invoice locked in a fixed order (source first, invoices by id): sum of allocations to an invoice ≤ its gross; sum of allocations from a payment ≤ its amount. Over-allocation → 409 `ALLOCATION_EXCEEDS_OPEN` (or the project's status) with the open amounts.
- Payment amount validated at the edge: positive integer minor units in the invoice's currency (`backend/data/money.md`); different currency → follow `domains/accounting/multi-currency.md`.
- Unallocating (payment reversed, cheque bounced, wrong invoice) writes reversing allocation rows; never delete or edit an allocation.
- Every query filters by `TenantId`; a customer id or invoice id from another tenant → 404.

### Standard — adds

- A payment received posts debit Bank/Cash, credit Receivables with the customer as party (`domains/accounting/general-ledger.md`); allocation itself posts nothing, it is sub-ledger matching. The customer's ledger balance must equal sum of open invoices − unallocated payments and credits.
- Default allocation when the customer names no invoice: oldest due date first, then oldest number; the owner's rule wins. The leftover stays as unallocated customer credit.
- Credit notes allocate like payments (`domains/accounting/credit-notes.md`).
- Payment state derived from open amount: `PaymentStatus` = `Open`, `PartiallyPaid`, `Paid`, never set by hand and separate from the invoice's issue status (`draft`/`issued`, `domains/billing/vat-egypt.md`).
- Aging as of date D (tenant zone, default `Africa/Cairo`): open amount at D = gross − allocations with `AllocationDate <= D`; bucket by `D − DueDate` days: `Current` (not due), `1–30`, `31–60`, `61–90`, `91+`. Buckets are configuration.
- Unallocated credits appear in aging as a separate negative column, not netted into the oldest bucket.
- Customer statement: opening balance, documents and payments in date order, running balance, closing balance; from the ledger, so it matches the books.

### Advanced — adds

- Post-dated cheques (common in Egypt): recorded as `ChequesReceivable` with `MaturityDate`; they reduce the customer balance only when deposited and cleared per the accountant's policy; a bounced cheque reverses its posting and allocations and can add a configured fee as a debit note.
- Credit limit: issuing an invoice that pushes the balance over the limit → 409 unless a permitted role overrides; checked with the customer row locked.
- Collections: reminders at configured bucket transitions as background jobs (`domains/messaging/notifications.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Invoice 1,000.00, payments 400.00 then 600.00 | Two allocations; payment state `PartiallyPaid` then `Paid`; open 0 |
| One payment of 2,500.00 for invoices of 1,000.00 and 1,200.00 | Allocated oldest first; 300.00 left as unallocated credit |
| Payment of 600.00 against an invoice with 500.00 open | 409 if the user forced that invoice; or 500.00 allocated and 100.00 left unallocated, per the user's choice |
| Cheque bounces after allocation | Reversal allocations and a reversing entry; invoice back to `Open`; aging as of earlier dates unchanged |
| Aging as of 31 March run in May | Uses allocations dated on or before 31 March; May payments ignored |
| Due date 30 April, aging as of 30 April 23:30 Cairo | `Current`; it becomes `1–30` on 1 May |
| Credit note 200.00 issued before the payment arrives | Allocated to the invoice; payment of 800.00 closes it |
| Old rows: invoices with a `PaidAmount` column and no allocations | Migrated to one allocation per invoice dated at its last payment date; the column is then derived |
| Data at 100×: aging for 200k open invoices | One grouped query with `FILTER` per bucket; aging as of today reads a partial index `(TenantId, CustomerId, DueDate) WHERE "OpenMinor" > 0`; aging as of a past date D also includes invoices issued on or before D that have allocations dated after D, never excludes them by today's payment state |
| Allocation of customer A's payment to customer B's invoice (same tenant, forged id) | The invoice update matches no row; rolled back; nothing allocated |
| Twice / parallel: two cashiers allocate the same payment to different invoices | Payment row locked first, then invoices by id; the second waits, sees the reduced unallocated amount and gets 409 `ALLOCATION_EXCEEDS_UNALLOCATED` if its amount no longer fits |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function Allocate(Tx: TTx, TenantId: string, PaymentId: string, InvoiceId: string, AmountMinor: bigint, AllocationDate: string) {
  if (AmountMinor <= 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "AmountMinor", Code: "too_small" }])
  const [Pay] = await Tx.update(Payments).set({ UnallocatedMinor: sql`${Payments.UnallocatedMinor} - ${AmountMinor}` })
    .where(and(eq(Payments.TenantId, TenantId), eq(Payments.Id, PaymentId), gte(Payments.UnallocatedMinor, AmountMinor)))
    .returning({ CustomerId: Payments.CustomerId, Currency: Payments.Currency })
  if (!Pay) throw new AppError("ALLOCATION_EXCEEDS_UNALLOCATED", 409)
  const [Inv] = await Tx.update(Invoices).set({ OpenMinor: sql`${Invoices.OpenMinor} - ${AmountMinor}` })
    .where(and(eq(Invoices.TenantId, TenantId), eq(Invoices.Id, InvoiceId), eq(Invoices.CustomerId, Pay.CustomerId),
      eq(Invoices.Currency, Pay.Currency), gte(Invoices.OpenMinor, AmountMinor)))
    .returning({ Id: Invoices.Id })
  if (!Inv) throw new AppError("ALLOCATION_EXCEEDS_OPEN", 409)
  await Tx.insert(Allocations).values({ TenantId, SourceType: "Payment", SourceId: PaymentId, InvoiceId, AmountMinor, AllocationDate })
}
```

The invoice update also requires the payment's customer and currency, so one customer's money can never settle another customer's invoice; a missing, foreign or mismatched invoice and an over-allocation both end in `409 ALLOCATION_EXCEEDS_OPEN` with nothing written (a separate lookup may return `404` first when the screen needs it). The two conditional updates are the guards and take the row locks, always payment first, then invoice, so parallel allocations cannot deadlock; a throw rolls back both. Allocating one payment to several invoices sorts the invoices by id first.

## Verify

- [ ] `[M]` 20 parallel allocations of 100.00 against a 1,000.00 payment and many invoices allocate exactly 1,000.00.
- [ ] `[M]` Sum of allocations per invoice never exceeds its gross (`CHECK` on `OpenMinor`).
- [ ] `[S]` Aging as of a past date is unchanged after a later payment.
- [ ] `[S]` Customer ledger balance equals open invoices − unallocated credit for every customer.
- [ ] `[A]` A bounced cheque restores the invoice's open amount and posts a reversal.

## Pitfalls

- **`PaidAmount` overwritten from the client** → lost updates and drift → allocations with relative cached columns.
- **Aging from today's open amount for a past date** → historical aging changes → allocations by date.
- **Netting unallocated credit into the oldest bucket** → hides both the debt and the credit → separate column.

## Related

`domains/accounting/credit-notes.md` · `domains/accounting/general-ledger.md` · `domains/accounting/multi-currency.md` · `backend/data/money.md` · `backend/data/concurrency.md` · `domains/billing/refunds.md`
