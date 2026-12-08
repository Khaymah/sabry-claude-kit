# Accounts payable

- **Situation:** supplier bills ("فواتير الموردين", "المشتريات الآجلة"), recording and approving bills, paying suppliers in a payment run, "الفاتورة اتسجلت مرتين", "المورد اتدفعله مرتين", partial payments, supplier balance and aging.
- **Skip when:** purchases are paid on the spot and never recorded as payables (petty cash only).
- **Decision:** a bill is an issued document unique per `(TenantId, SupplierId, NormalisedSupplierInvoiceNo)` and payable only after approval; payments go through payment runs whose bills are claimed by a conditional status change, so a bill can be in only one unpaid run or payment at a time, and allocation follows the same open-item rules as receivables. Approval thresholds, the normalisation rule and status codes the owner or project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Bills recorded and paid one at a time, duplicate number blocked |
| Standard | Approval, payment runs, partial payments, fuzzy duplicate warnings, aging |
| Advanced | Three-way match with purchase orders and receipts, bank payment files, e-invoices received from the authority |

## Rules

### Minimum — always, never cut

- `Bills (Id, TenantId, SupplierId, SupplierInvoiceNo, NormalisedNo, BillDate, DueDate, Currency, NetMinor, VatMinor, GrossMinor, OpenMinor, Status, Version)` with unique `(TenantId, SupplierId, NormalisedNo)`; a second bill with the same number → 409 `BILL_DUPLICATE` with the existing bill's id.
- `NormalisedNo` = trimmed, upper-cased, Arabic-Indic digits mapped to ASCII, spaces, `-` and `/` removed; the owner may also strip leading zeros. Computed in one function used by every entry path (form, import, e-invoice pull).
- A bill posts debit Expense or Inventory and `VatInput`, credit Payables with the supplier as party (`domains/accounting/general-ledger.md`); an issued bill is immutable, corrected by a supplier credit note or a reversal.
- Paying a bill uses `Allocations` exactly like receivables (`domains/accounting/accounts-receivable.md`): conditional decrement of `OpenMinor`, never above it → 409.
- Every money-moving call to a bank or payment provider carries an idempotency key per payment (`backend/reliability/idempotency.md`).
- Amounts validated at the edge as positive integer minor units below `Number.MAX_SAFE_INTEGER` (sent as strings when the project does), with `CHECK ("GrossMinor" = "NetMinor" + "VatMinor")` and `CHECK ("OpenMinor" BETWEEN 0 AND "GrossMinor")`; `SupplierInvoiceNo` 1–50 characters.
- Tenant filter on every query; a supplier id from another tenant → 404.

### Standard — adds

- Statuses: `Draft` → `PendingApproval` → `Approved` → `InRun` → `PartiallyPaid` | `Paid`; a `PartiallyPaid` bill can enter a later run (`PartiallyPaid` → `InRun`); `Rejected` and `Cancelled` from the early states. Every move is a conditional `UPDATE … WHERE "Status" = <expected>`.
- Approval by amount thresholds per role (`backend/auth/rbac.md`); the person who entered a bill cannot approve it.
- Soft duplicate check on save: same supplier and gross within the last 90 days, or same supplier number pattern ignoring one character, shows a warning that the user must confirm with a reason; the reason is audited (`backend/data/audit-log.md`).
- Payment run: select approved bills due by a date (Africa/Cairo), propose one payment per supplier and currency, review, approve, execute. Creating the run moves its bills `Approved` or `PartiallyPaid` (with `OpenMinor > 0`) → `InRun` in one statement; bills that fail the condition are reported, not included.
- Executing a run creates payments and allocations in one transaction per supplier; a failed supplier payment releases its bills back to `Approved`, or `PartiallyPaid` when part was already paid (derived from `OpenMinor < GrossMinor`); the rest of the run continues.
- Withholding tax is deducted at payment when the supplier and service type require it (`domains/accounting/withholding-tax-egypt.md`).
- Supplier aging uses the same buckets and as-of rules as receivables.

### Advanced — adds

- Three-way match: bill lines matched to purchase order lines and goods receipts; quantity or price above the configured tolerance holds the bill in `MatchException`.
- Bank payment file export per run, generated once and stored; regenerating returns the same file; the bank's response file is imported to mark payments executed or failed.
- Bills received as e-invoices from the authority are matched by `AuthorityUuid` (unique) and supplier tax id (`domains/accounting/e-invoice-egypt.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Bill "INV-00123" then "inv 123" from the same supplier | Same `NormalisedNo` if the owner strips zeros; 409 `BILL_DUPLICATE` |
| Same number from two different suppliers | Allowed; uniqueness is per supplier |
| Same supplier, same amount, different number, 3 days apart | Warning with the earlier bill; saved only after confirm with a reason |
| Bill in a payment run, accountant also pays it manually | Manual payment requires `Approved` or `PartiallyPaid`; `InRun` → 409 `BILL_IN_RUN` |
| Two runs created at the same moment for overlapping bills | Each bill moves to `InRun` once; the second run gets only the bills still `Approved` or `PartiallyPaid` |
| Bank transfer for one supplier fails inside a run | That supplier's bills return to `Approved` (or `PartiallyPaid` if part was paid before); others stay paid; run status `PartiallyExecuted` |
| Bank call times out | Payment `Unknown`; next attempt reuses the same idempotency key and queries the bank first |
| Supplier credit note larger than open bills | Remainder stays as a debit balance with the supplier |
| Old rows: bills imported without supplier numbers | `NormalisedNo` = `LEGACY-<Id>`; duplicates among them listed for review, not blocked |
| Data at 100×: payment run over 20k due bills | Index `(TenantId, Status, DueDate)` serves the claim; bills claimed with one `UPDATE … WHERE "TenantId" = $1 AND "Status" IN ('Approved', 'PartiallyPaid') AND "DueDate" <= $2 RETURNING`; payments grouped per supplier in SQL |
| Twice / parallel: double-click on "save bill" or the same import twice | Unique `(TenantId, SupplierId, NormalisedNo)`; second insert → 409 (import: row error) |

## Example — Standard, Bun + Hono + Drizzle

```ts
const ARABIC_DIGITS = /[٠-٩]/g

export const NormaliseBillNo = (Raw: string, StripZeros: boolean) => {
  const Base = Raw.trim().toUpperCase().replace(ARABIC_DIGITS, (D) => String(D.charCodeAt(0) - 0x0660)).replace(/[\s\-\/]/g, "")
  return StripZeros ? Base.replace(/(^|[^0-9])0+(?=\d)/g, "$1") : Base
}

export async function CreateRun(TenantId: string, RunId: string, DueBy: string) {
  return db.transaction(async (Tx) => {
    const Claimed = await Tx.update(Bills)
      .set({ Status: "InRun", RunId })
      .where(and(eq(Bills.TenantId, TenantId), inArray(Bills.Status, ["Approved", "PartiallyPaid"]), lte(Bills.DueDate, DueBy), gt(Bills.OpenMinor, 0n)))
      .returning({ Id: Bills.Id, SupplierId: Bills.SupplierId, Currency: Bills.Currency, OpenMinor: Bills.OpenMinor })
    return Claimed
  })
}
```

`CreateRun` runs after the `PaymentRuns` row was inserted for this tenant, and `DueBy` is validated as a date; it claims every eligible bill in one statement; a bill another run claimed a moment earlier is `InRun` and no longer matches.

## Verify

- [ ] `[M]` Entering the same supplier number with different spacing or Arabic digits fails with 409.
- [ ] `[M]` Paying more than a bill's open amount fails, also in parallel.
- [ ] `[S]` Two parallel runs never contain the same bill.
- [ ] `[S]` A failed supplier transfer returns its bills to `Approved` and leaves the rest paid.
- [ ] `[A]` Regenerating a run's bank file returns identical bytes.

## Pitfalls

- **Duplicate check only on the raw number** → "INV-1" and "inv 1" both paid → normalised unique key.
- **Bills selected for a run with a `SELECT`, then updated** → two runs pay the same bill → claim by conditional update.
- **Approver can approve their own bill** → no control → separation of duties.

## Related

`domains/accounting/accounts-receivable.md` · `domains/accounting/withholding-tax-egypt.md` · `domains/accounting/general-ledger.md` · `backend/reliability/idempotency.md` · `backend/data/concurrency.md` · `backend/auth/rbac.md`
