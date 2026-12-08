# Payment allocation rules

- **Situation:** "تسوية الدفعات على الفواتير", automatic allocation of a receipt to invoices, the customer says which invoices they paid, unapply and reapply a payment, small differences and bank charges deducted by the customer's bank, early-payment discount, customer withholding tax deducted from the payment, netting a customer who is also a supplier, refunding a credit balance.
- **Skip when:** the basic open-item mechanics (the `Allocations` table, locks, over-allocation guard, aging) are all that is needed: `domains/accounting/accounts-receivable.md` owns them. This file adds the rules around them, for receivables and payables alike.
- **Decision:** allocation follows one stated order (the payer's remittance first, else oldest due date, then oldest number), runs with the payment and all candidate documents locked in id order before any amount is decided, and settles differences only through explicit, posted documents (write-off within a tolerance, discount, withholding, FX difference); unapplying writes reversing allocation rows dated the day of the action, so history and past aging never change. Tolerances, discount terms, the order and who may override them are the owner's policy and win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Oldest-first auto allocation, manual choice of invoices, unapply |
| Standard | Remittance matching, small-difference write-off, customer withholding, refunds of credit, the same rules for suppliers |
| Advanced | Early-payment discounts, cross-currency allocation with FX, netting receivables and payables, bulk remittance files |

## Rules

### Minimum — always, never cut

- Order when the payer names nothing: oldest `DueDate`, then oldest issue date, then number; the leftover stays unallocated credit (or debit balance with a supplier).
- Lock the payment row first, then every candidate invoice in id order (`SELECT … FOR UPDATE ORDER BY "Id"`), then decide amounts in due-date order in memory, then write all allocations; locking in due-date order invites deadlocks with a parallel allocation (`backend/data/concurrency.md`).
- Writes are set-based: one conditional `UPDATE … FROM (VALUES …)` decrementing each invoice's `OpenMinor` (`WHERE "OpenMinor" >= amount`) and one multi-row insert of `Allocations`; the number of updated rows must equal the plan, else 409 `ALLOCATION_EXCEEDS_OPEN` and rollback.
- Only documents of the same tenant, party and currency are candidates; anything else is not found (404 for a named id).
- Unapply = reversing allocation rows (`ReversesAllocationId`) dated the action day, restoring open amounts in the same transaction; never delete or edit an allocation; past aging stays as it was.
- Allocations post nothing themselves; any difference that changes the books (write-off, discount, withholding, FX) is its own posted document in an open period (`domains/accounting/general-ledger.md`).

### Standard — adds

- Remittance first: invoice numbers in the payment reference or an uploaded remittance are matched (normalised like bill numbers in `domains/accounting/accounts-payable.md`); unmatched remainder falls back to the default order.
- Small difference: when a payment leaves an invoice open by at most the tolerance (default 5.00 EGP, owner setting), the user may close it with a `WriteOff` document posting debit `SmallDifferences` (or `BankCharges`), credit Receivables, allocated like a credit; above the tolerance needs a permitted role and a reason.
- Customer withholding: the receipt records cash plus `WhtReceivableMinor` with the certificate number; the allocation covers the gross (`domains/accounting/withholding-tax-egypt.md`).
- Refund of an unallocated credit is a payment out allocated against that credit; refunding more than the unallocated amount → 409 `ALLOCATION_EXCEEDS_UNALLOCATED`.
- New invoice for a customer with unallocated credit: auto-apply only when the owner enables it; otherwise it is suggested.
- Suppliers use the same rules mirrored: supplier payments and supplier advances against bills (`domains/accounting/supplier-advances.md`).

### Advanced — adds

- Early-payment discount (e.g. 2% within 10 days): taken only when the payment date is within the terms; issued as a credit note when it must reduce VAT, or as `DiscountAllowed` when the accountant says VAT is unaffected (confirm with the accountant).
- Cross-currency: a USD payment against a USD invoice clears the invoice's functional amount and posts realised FX (`domains/accounting/multi-currency.md`); a payment in another currency than the invoice needs an explicit conversion document first.
- Netting a party that is both customer and supplier: a `Netting` document allocates the same amount against a receivable and a payable and posts debit Payables, credit Receivables; it needs both parties linked and the counterpart's written agreement on file.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Payment 2,500.00, invoices due 1 Mar (1,000.00), 15 Mar (1,200.00), 1 Apr (800.00) | 1,000.00 and 1,200.00 settled, 300.00 to the April invoice; nothing unallocated |
| Remittance names the April invoice only | 800.00 to April first, then 1,700.00 oldest-first |
| Customer pays 9,996.50 on a 10,000.00 invoice, tolerance 5.00 | Allocation 9,996.50 and a `WriteOff` of 3.50 closing the invoice; above 5.00 the button needs a permitted role |
| Customer deducted 1% withholding: 9,900.00 cash on 10,000.00 | Receipt of 9,900.00 cash plus 100.00 `WhtReceivable` with the certificate number; invoice fully allocated |
| Payment allocated to the wrong invoice last month (closed) | Unapply and reapply dated today; aging as of last month unchanged; no entry posted |
| Refund of 300.00 credit when only 200.00 is unallocated | 409 `ALLOCATION_EXCEEDS_UNALLOCATED` |
| Old rows: payments migrated without allocations | Auto-allocation run in dry-run mode first, reviewed, then applied with `AllocationDate` = the payment date |
| Data at 100×: one customer with 3,000 open invoices and a large payment | Candidates locked by one ordered query, amounts decided in memory, one `UPDATE … FROM (VALUES …)` and one insert; five statements regardless of invoice count |
| Invoice id of another customer or tenant in the allocation request | Not a candidate: 404 `INVOICE_NOT_FOUND`; nothing allocated |
| Twice / parallel: auto-allocation on receipt and a cashier's manual allocation of the same payment | Payment row locked first: the second waits, recomputes against the reduced unallocated amount, and gets 409 `ALLOCATION_EXCEEDS_UNALLOCATED` if its plan no longer fits |
| Twice / parallel: two payments auto-allocate to the same customer's invoices | Invoices locked in id order by both: no deadlock; the second sees reduced open amounts and allocates the rest |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function AutoAllocate(Tx: TTx, TenantId: string, PaymentId: string, OnDate: string) {
  const [Pay] = await Tx.select({ Unallocated: Payments.UnallocatedMinor, CustomerId: Payments.CustomerId, Currency: Payments.Currency })
    .from(Payments).where(and(eq(Payments.TenantId, TenantId), eq(Payments.Id, PaymentId))).for("update")
  if (!Pay) throw new AppError("PAYMENT_NOT_FOUND", 404)
  const Open = await Tx.select({ Id: Invoices.Id, OpenMinor: Invoices.OpenMinor, DueDate: Invoices.DueDate, IssueDate: Invoices.IssueDate, Number: Invoices.Number })
    .from(Invoices).where(and(eq(Invoices.TenantId, TenantId), eq(Invoices.CustomerId, Pay.CustomerId), eq(Invoices.Currency, Pay.Currency), gt(Invoices.OpenMinor, 0n)))
    .orderBy(Invoices.Id).for("update")
  const Ordered = [...Open].sort((A, B) => A.DueDate.localeCompare(B.DueDate) || A.IssueDate.localeCompare(B.IssueDate) || A.Number.localeCompare(B.Number, "en", { numeric: true }))
  let Left = Pay.Unallocated
  const Plan: { InvoiceId: string; AmountMinor: bigint }[] = []
  for (const I of Ordered) {
    if (Left === 0n) break
    const Take = I.OpenMinor < Left ? I.OpenMinor : Left
    Plan.push({ InvoiceId: I.Id, AmountMinor: Take })
    Left -= Take
  }
  if (Plan.length === 0) return []
  const Values = sql.join(Plan.map((P) => sql`(${P.InvoiceId}::uuid, ${P.AmountMinor}::bigint)`), sql`, `)
  const Updated = await Tx.execute(sql`
    UPDATE "Invoices" I SET "OpenMinor" = I."OpenMinor" - V.A
    FROM (VALUES ${Values}) AS V(Id, A)
    WHERE I."TenantId" = ${TenantId} AND I."Id" = V.Id AND I."OpenMinor" >= V.A
    RETURNING I."Id"`)
  if (Updated.length !== Plan.length) throw new AppError("ALLOCATION_EXCEEDS_OPEN", 409)
  await Tx.update(Payments).set({ UnallocatedMinor: Left }).where(and(eq(Payments.TenantId, TenantId), eq(Payments.Id, PaymentId)))
  await Tx.insert(Allocations).values(Plan.map((P) => ({ TenantId, SourceType: "Payment", SourceId: PaymentId, InvoiceId: P.InvoiceId, AmountMinor: P.AmountMinor, AllocationDate: OnDate })))
  return Plan
}
```

Writing `UnallocatedMinor` as an absolute value is safe here only because the payment row is locked `FOR UPDATE` for the whole transaction; the `CHECK ("UnallocatedMinor" >= 0)` from the receivables playbook stays as the last guard. `sql.join` builds one parameterised `VALUES` list; never interpolate ids into the string. The update was run with drizzle-orm 0.45 and postgres.js on PostgreSQL 16: the casts type the `VALUES` columns, and the row count equals the plan. Invoice numbers sort numerically (`INV-9` before `INV-10`).

## Verify

- [ ] `[M]` Parallel auto and manual allocation of one payment never allocates more than its amount.
- [ ] `[M]` Unapply leaves aging as of any earlier date unchanged.
- [ ] `[S]` A write-off above the tolerance is refused for a role without the permission.
- [ ] `[S]` Allocation of a 3,000-invoice customer runs in a constant number of queries.
- [ ] `[A]` Netting posts one entry and leaves both party balances reduced by the same amount.

## Pitfalls

- **Locking invoices in due-date order** → deadlocks between parallel allocations → lock by id, decide by due date.
- **Fixing a 3.50 shortfall by editing the invoice** → issued document changed, VAT wrong → `WriteOff` document.
- **Unapply dated on the original payment date** → closed periods and past aging move → date the reversal today.

## Related

`domains/accounting/accounts-receivable.md` · `domains/accounting/accounts-payable.md` · `domains/accounting/supplier-advances.md` · `domains/accounting/withholding-tax-egypt.md` · `domains/accounting/multi-currency.md` · `backend/data/concurrency.md`
