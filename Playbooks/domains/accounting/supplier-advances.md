# Supplier advances

- **Situation:** "دفعة مقدمة للمورد", "مقدم تعاقد", paying a supplier or contractor before the goods or the bill arrive, down payment on an import order, deducting the advance from the bill when it comes, an advance that was never delivered against, supplier refunds the advance, withholding tax on an advance, a USD advance before the goods arrive.
- **Skip when:** the business never pays before receiving a bill; customer down payments are customer credits (`domains/accounting/payment-allocation.md`), and staff advances are `domains/accounting/expense-claims.md`.
- **Decision:** an advance is a payment posted to a `SupplierAdvances` asset account with the supplier as party (never an expense and never netted silently into payables), optionally capped by the purchase order it belongs to; it is consumed only by explicit application documents that allocate it to bills (debit Payables, credit `SupplierAdvances`), with the advance and the bill locked, so it can never be applied beyond its open amount, and an unused remainder is either refunded or stays visible in advance aging. Caps, VAT and withholding treatment of advances are the accountant's policy and win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Occasional advances applied to the next bill |
| Standard | Advances tied to purchase orders, caps, partial application, refunds, advance aging, withholding |
| Advanced | Foreign-currency advances for imports, contractor retention and progress billing, tax invoices issued for advances |

## Rules

### Minimum — always, never cut

- `SupplierAdvances (Id, TenantId, SupplierId, PurchaseOrderId, Currency, AmountMinor, OpenMinor, PaidOn, Status, PaymentId, Version)` with `CHECK ("OpenMinor" BETWEEN 0 AND "AmountMinor")`.
- Paying an advance posts debit `SupplierAdvances`, credit Bank, both with the supplier as party, `SourceType = 'SupplierAdvance'` (`domains/accounting/general-ledger.md`); the bank call carries an idempotency key per advance (`backend/reliability/idempotency.md`).
- Application = one `AdvanceApplications (Id, TenantId, AdvanceId, BillId, AmountMinor, AppliedOn, ReversesApplicationId)` row plus conditional decrements of the advance's and the bill's `OpenMinor` (advance first, then bill), posting debit Payables, credit `SupplierAdvances` for the amount; over either open amount → 409 `ADVANCE_EXCEEDS_OPEN`.
- Advance and bill must have the same tenant, supplier and currency; anything else → 404 for the named id.
- An application is undone by a reversing row and reversing entry dated the action day, never by deleting.
- Amounts validated at the edge as positive integer minor units → 400 `VALIDATION_FAILED`.
- Supplier balances in reports show payables and advances side by side; a supplier's net position is computed, the accounts are not merged.

### Standard — adds

- Cap: the sum of advances against a purchase order ≤ the PO's total (or the owner's percentage), checked with the PO row locked → else 409 `ADVANCE_EXCEEDS_PO`.
- Approval like any supplier payment (`domains/accounting/accounts-payable.md`); the requester does not approve.
- Bills against a PO with an open advance suggest the application; auto-application only when the owner enables it.
- Withholding: when the supplier's category requires withholding, it is computed on the advance at payment (the advance is a payment), and the final bill payment withholds only on the remaining base, so the total equals the bill's net × rate (`domains/accounting/withholding-tax-egypt.md`); confirm the base treatment with the accountant.
- Refund: money back from the supplier posts debit Bank, credit `SupplierAdvances`, decrementing `OpenMinor`; a refund above the open amount → 409.
- Advance aging by `PaidOn`: advances open longer than the policy (default 90 days) with no receipt against the PO are flagged for follow-up.
- Period rules from `domains/accounting/period-close.md`: an application dated in a closed period gets 422 `PERIOD_CLOSED`, or is dated the first open day when the owner chose that late-posting rule.

### Advanced — adds

- Foreign-currency advances for goods are prepayments (non-monetary): not revalued at month end, and the part of the goods' cost covered by the advance uses the advance's rate, the rest the bill's rate (`domains/accounting/multi-currency.md`); confirm with the accountant.
- If the supplier issues a tax invoice for the advance itself, input VAT is claimed on that invoice and the final invoice shows the advance deducted; the VAT treatment follows the documents received, confirmed by the accountant (`domains/billing/vat-egypt.md`).
- Contractors: progress bills with advance recovery as a percentage of each bill, plus retention held until handover.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Advance 30,000.00, bill of 100,000.00 | Application 30,000.00; the bill's open amount 70,000.00 is paid normally |
| Advance 30,000.00, bill of 20,000.00 | Application 20,000.00; 10,000.00 advance stays open for the next bill or a refund |
| Apply 35,000.00 from an advance with 30,000.00 open | 409 `ADVANCE_EXCEEDS_OPEN`; nothing written |
| Second advance would bring a 200,000.00 PO to 210,000.00 of advances | 409 `ADVANCE_EXCEEDS_PO` |
| Supplier refunds 10,000.00 of an unused advance | Debit Bank, credit `SupplierAdvances`; advance closed when `OpenMinor` reaches 0 |
| USD advance of 10,000.00 at 48.00, goods billed USD 25,000.00 at 50.00 | Covered part 480,000.00 EGP at the advance's rate, remaining 15,000.00 at 50.00 = 750,000.00; no revaluation of the advance in between |
| Advance paid in March (closed), application in April | Application dated in April; March figures unchanged |
| Old rows: advances recorded as supplier debit balances inside payables | Reclassified by one entry per supplier to `SupplierAdvances` at go-live, with advance rows created for each open amount |
| Data at 100×: 15k open advances | Advance aging is one grouped query on `(TenantId, Status, PaidOn)`; bill entry suggests advances by `(TenantId, SupplierId, Status)` index |
| Advance id of another tenant, or a bill of another supplier, in an application | 404 `ADVANCE_NOT_FOUND` / `BILL_NOT_FOUND`; nothing allocated |
| Twice / parallel: two bills apply the same advance at once | Advance decremented first by a conditional update: the second waits, sees the reduced open amount and gets 409 if it no longer fits |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ApplyAdvance(Tx: TTx, TenantId: string, AdvanceId: string, BillId: string, AmountMinor: bigint, OnDate: string) {
  if (AmountMinor <= 0n) throw new AppError("VALIDATION_FAILED", 400, { Field: "Amount" })
  const [Adv] = await Tx.update(SupplierAdvancesTable).set({ OpenMinor: sql`${SupplierAdvancesTable.OpenMinor} - ${AmountMinor}` })
    .where(and(eq(SupplierAdvancesTable.TenantId, TenantId), eq(SupplierAdvancesTable.Id, AdvanceId), gte(SupplierAdvancesTable.OpenMinor, AmountMinor)))
    .returning({ SupplierId: SupplierAdvancesTable.SupplierId, Currency: SupplierAdvancesTable.Currency })
  if (!Adv) {
    const [Known] = await Tx.select({ Id: SupplierAdvancesTable.Id }).from(SupplierAdvancesTable)
      .where(and(eq(SupplierAdvancesTable.TenantId, TenantId), eq(SupplierAdvancesTable.Id, AdvanceId)))
    throw Known ? new AppError("ADVANCE_EXCEEDS_OPEN", 409) : new AppError("ADVANCE_NOT_FOUND", 404)
  }
  const [Bill] = await Tx.update(Bills).set({ OpenMinor: sql`${Bills.OpenMinor} - ${AmountMinor}` })
    .where(and(eq(Bills.TenantId, TenantId), eq(Bills.Id, BillId), eq(Bills.SupplierId, Adv.SupplierId), eq(Bills.Currency, Adv.Currency),
      inArray(Bills.Status, ["Approved", "PartiallyPaid"]), gte(Bills.OpenMinor, AmountMinor)))
    .returning({ Id: Bills.Id })
  if (!Bill) {
    const [Known] = await Tx.select({ Id: Bills.Id }).from(Bills)
      .where(and(eq(Bills.TenantId, TenantId), eq(Bills.Id, BillId), eq(Bills.SupplierId, Adv.SupplierId), eq(Bills.Currency, Adv.Currency)))
    throw Known ? new AppError("ADVANCE_EXCEEDS_OPEN", 409) : new AppError("BILL_NOT_FOUND", 404)
  }
  const [App] = await Tx.insert(AdvanceApplications).values({ TenantId, AdvanceId, BillId, AmountMinor, AppliedOn: OnDate }).returning({ Id: AdvanceApplications.Id })
  const M = await MappedAccounts(Tx, TenantId, ["Payables", "SupplierAdvances"])
  const Party = { PartyType: "Supplier", PartyId: Adv.SupplierId }
  await PostDocument(Tx, TenantId, { Type: "AdvanceApplication", Id: App.Id, Purpose: "Apply", Date: OnDate }, [
    { AccountId: M.Payables, DebitMinor: AmountMinor, CreditMinor: 0n, ...Party },
    { AccountId: M.SupplierAdvances, DebitMinor: 0n, CreditMinor: AmountMinor, ...Party },
  ])
  return App.Id
}
```

The two conditional updates are the guards and take the row locks, always advance first, then bill, so parallel applications cannot deadlock; a bill of another supplier, currency or tenant is reported as 404 `BILL_NOT_FOUND` (an existing one that is over-applied or not payable as 409), and the throw rolls back the advance decrement. A bill already in a payment run (`InRun`) is excluded, so a run and an application cannot both settle the same open amount (`domains/accounting/accounts-payable.md`). The bill's `PaymentStatus` follows from `OpenMinor` as in the payables playbook. `MappedAccounts` reads `AccountMappings` for the roles with the tenant filter and throws 422 `ACCOUNT_MAPPING_MISSING`.

## Verify

- [ ] `[M]` 20 parallel applications of one advance never apply more than its amount.
- [ ] `[M]` `SupplierAdvances` balance per supplier equals the sum of open advances.
- [ ] `[S]` Advances against a PO never exceed its cap, also in parallel.
- [ ] `[S]` Total withholding over the advance and the final payment equals the bill's net × rate.
- [ ] `[A]` A USD advance is not revalued at month end and the goods' cost uses its rate for the covered part.

## Pitfalls

- **Posting the advance as an expense** → costs in the wrong month and no record of what the supplier owes us → `SupplierAdvances` asset.
- **Netting advances into payables** → balance sheet understates both and old advances disappear → separate account, side by side.
- **Withholding again on the full bill after withholding on the advance** → over-withholding → only the remaining base.

## Related

`domains/accounting/accounts-payable.md` · `domains/accounting/payment-allocation.md` · `domains/accounting/withholding-tax-egypt.md` · `domains/accounting/multi-currency.md` · `domains/inventory/purchase-orders-receiving.md` · `backend/data/concurrency.md`
