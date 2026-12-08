# Petty cash

- **Situation:** "العهدة", "النثرية", "صندوق المصروفات النثرية", a custodian (امين العهدة) paying small expenses in cash, expense vouchers with receipts, replenishing the float, surprise cash count, shortage in the custodian's cash, handing the fund to another employee.
- **Skip when:** the cash is a POS drawer taking sales (`domains/restaurants/cash-drawer-shifts.md`), or an employee spends their own money and asks to be paid back (`domains/accounting/expense-claims.md`).
- **Decision:** each petty-cash fund is an imprest float with its own ledger account and one custodian; every expense is an approved voucher posted through the ledger (debit expense and, only with a valid tax invoice, input VAT; credit the fund account), the fund's spent amount is a guarded counter that can never exceed the float, and replenishment claims all approved, unreplenished vouchers in one statement and restores the float with one bank-to-fund entry. Float size, per-voucher limit, receipt threshold and the shortage policy the owner or accountant states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One fund, vouchers posted to expense accounts, replenishment |
| Standard | Several funds per branch, approval, receipts, cash counts and variances, custodian handover |
| Advanced | Funds in foreign currency, policy limits per category, spend analytics and duplicate-receipt detection |

## Rules

### Minimum — always, never cut

- `PettyCashFunds (Id, TenantId, AccountId, CustodianId, Currency, FloatMinor, SpentMinor, MaxVoucherMinor, Status, Version)` with `CHECK ("SpentMinor" BETWEEN 0 AND "FloatMinor")`; each fund has its own posting account (a child of Cash), never a shared one.
- `PettyCashVouchers (Id, TenantId, FundId, Number, VoucherDate, PayeeName, ExpenseAccountId, CostCentreId, NetMinor, VatMinor, GrossMinor, HasTaxInvoice, ReceiptFileId, Status, CreatedBy, ReplenishmentId, EntryId)` with `CHECK ("GrossMinor" = "NetMinor" + "VatMinor")` and `CHECK ("HasTaxInvoice" OR "VatMinor" = 0)`.
- Approving a voucher increments `SpentMinor` with one conditional update (`WHERE "SpentMinor" + $gross <= "FloatMinor"`) and posts debit expense (+ `VatInput`), credit the fund account, dated `VoucherDate`, in the same transaction; no row → 409 `PETTY_CASH_INSUFFICIENT`.
- Input VAT is claimed only when the receipt is a tax invoice carrying the supplier's tax registration number; a plain shop receipt posts the whole gross to expense (confirm the rule with the owner's accountant).
- Amounts validated at the edge: positive integer minor units in the fund's currency, `GrossMinor <= MaxVoucherMinor` → else 400 `VALIDATION_FAILED`; a voucher in another currency → 422 `CURRENCY_MISMATCH`.
- A posted voucher is never edited or deleted; a wrong voucher is reversed (`domains/accounting/journal-entries.md`): before replenishment the reversal debits the fund account and decrements `SpentMinor`; after it, the returned cash is deposited (debit Bank) and `SpentMinor` is untouched.
- Tenant filter on every query; a custodian sees and submits only their own funds' vouchers.

### Standard — adds

- Statuses `Draft` → `Submitted` → `Approved` (posted) | `Rejected`; the approver is never the custodian or the payee (`backend/workflows/approvals.md`).
- Receipt image required above a threshold (default 200.00 EGP) through `backend/data/attachments-model.md`; the same file hash on two vouchers → warning that needs a reason.
- Replenishment: one `UPDATE "PettyCashVouchers" SET "ReplenishmentId" = $r WHERE "TenantId" = $t AND "FundId" = $f AND "Status" = 'Approved' AND "ReplenishmentId" IS NULL RETURNING "GrossMinor"` claims the vouchers; the sum is paid debit fund account, credit Bank, and `SpentMinor` decreases by exactly that sum in the same transaction.
- Cash count: `PettyCashCounts (Id, TenantId, FundId, CountedAt, CountedMinor, ExpectedMinor, VarianceMinor, CountedBy, WitnessBy)`; expected = float − spent − submitted-but-unapproved; counted blind (the counter does not see the expected figure).
- Variance posting per policy, each with an approver other than the counter: a shortage is an approved voucher of kind `Shortage` (debit the custodian's receivable with `PartyType = 'Employee'`, or an expense; credit the fund account) that adds to `SpentMinor`, so the next replenishment restores the float; an overage is deposited (debit Bank, credit other income) and leaves the fund at its float.
- Custodian change: a count, approval of every pending voucher, then the fund is reassigned; vouchers keep their original custodian.
- Float change: debit or credit the fund account against Bank by the difference and set `FloatMinor` in the same transaction (a new float below `SpentMinor` → 409 `PETTY_CASH_FLOAT_BELOW_SPENT`), audited (`backend/data/audit-log.md`).
- Closing a fund: count, post or reject every voucher, return the cash; status `Closed` only when the fund account balance is zero.

### Advanced — adds

- Category limits per voucher and per month; splitting one purchase into several vouchers under the limit (same payee, same day, sum above the limit) is flagged for review.
- Receipt reading by `ai/document-extraction.md`; nothing posts without a human approval.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Float 5,000.00, spent 4,800.00, voucher of 300.00 approved | 409 `PETTY_CASH_INSUFFICIENT`; replenish first or reject |
| Stationery 114.00 with a supermarket receipt (no tax registration number) | Posted as 114.00 expense; `VatMinor = 0` |
| Same 114.00 with a valid tax invoice | 100.00 expense, 14.00 `VatInput` (rate from the dated tax table, confirmed by the accountant) |
| Voucher dated 28 February approved on 3 March after February closed | Behaviour from `domains/accounting/period-close.md`: 422 `PERIOD_CLOSED`, or dated 1 March if the owner chose that rule |
| Count finds 950.00 where 1,000.00 is expected | Variance −50.00 stored once; after approval a `Shortage` voucher of 50.00 debits the custodian's receivable, credits the fund and is repaid by the next replenishment |
| Custodian approves their own voucher by calling the API | 403 `SELF_APPROVAL_FORBIDDEN` (`backend/workflows/approvals.md`); nothing posted |
| Old rows: vouchers kept in a notebook before go-live | Opening fund balance entered as the counted cash; old vouchers are not re-posted |
| Data at 100×: 60 branch funds, 3,000 vouchers each per month | Approval queue keyset-paged on `(TenantId, Status, VoucherDate, Id)`; replenishment claims a fund's vouchers in one statement on `(TenantId, FundId, Status) WHERE "ReplenishmentId" IS NULL` |
| Voucher for another tenant's fund id, or an amount of `"-50"` or 16 digits | Fund not found through the tenant filter → 404 `FUND_NOT_FOUND`; amounts → 400 `VALIDATION_FAILED` |
| Twice / parallel: two approvals that together exceed the remaining float | The conditional update lets the first through; the second gets 409 `PETTY_CASH_INSUFFICIENT` |
| Twice / parallel: replenishment clicked twice | The second claim finds no unclaimed vouchers → 409 `NOTHING_TO_REPLENISH`; one bank payment |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ApproveVoucher(Tx: TTx, TenantId: string, VoucherId: string, UserId: string) {
  const [V] = await Tx.update(PettyCashVouchers).set({ Status: "Approved" })
    .where(and(eq(PettyCashVouchers.TenantId, TenantId), eq(PettyCashVouchers.Id, VoucherId), eq(PettyCashVouchers.Status, "Submitted")))
    .returning()
  if (!V) throw new AppError("VOUCHER_NOT_SUBMITTED", 409)
  const [Fund] = await Tx.select({ AccountId: PettyCashFunds.AccountId, CustodianId: PettyCashFunds.CustodianId }).from(PettyCashFunds)
    .where(and(eq(PettyCashFunds.TenantId, TenantId), eq(PettyCashFunds.Id, V.FundId), eq(PettyCashFunds.Status, "Active"))).for("update")
  if (!Fund) throw new AppError("FUND_NOT_FOUND", 404)
  if (Fund.CustodianId === UserId || V.CreatedBy === UserId) throw new AppError("SELF_APPROVAL_FORBIDDEN", 403)
  const [Spent] = await Tx.update(PettyCashFunds).set({ SpentMinor: sql`${PettyCashFunds.SpentMinor} + ${V.GrossMinor}` })
    .where(and(eq(PettyCashFunds.TenantId, TenantId), eq(PettyCashFunds.Id, V.FundId),
      sql`${PettyCashFunds.SpentMinor} + ${V.GrossMinor} <= ${PettyCashFunds.FloatMinor}`))
    .returning({ Id: PettyCashFunds.Id })
  if (!Spent) throw new AppError("PETTY_CASH_INSUFFICIENT", 409)
  const M = await MappedAccounts(Tx, TenantId, ["VatInput"])
  const Lines = [
    { AccountId: V.ExpenseAccountId, CostCentreId: V.CostCentreId, DebitMinor: V.NetMinor, CreditMinor: 0n },
    ...(V.VatMinor > 0n ? [{ AccountId: M.VatInput, CostCentreId: null, DebitMinor: V.VatMinor, CreditMinor: 0n }] : []),
    { AccountId: Fund.AccountId, CostCentreId: null, DebitMinor: 0n, CreditMinor: V.GrossMinor },
  ]
  const { EntryId } = await PostDocument(Tx, TenantId, { Type: "PettyCashVoucher", Id: V.Id, Purpose: "Issue", Date: V.VoucherDate }, Lines)
  await Tx.update(PettyCashVouchers).set({ EntryId }).where(and(eq(PettyCashVouchers.TenantId, TenantId), eq(PettyCashVouchers.Id, V.Id)))
}
```

`MappedAccounts` reads `AccountMappings` for the given roles with the tenant filter and throws 422 `ACCOUNT_MAPPING_MISSING`; `PostDocument` locks the period and enforces balance and the unique source key (`domains/accounting/general-ledger.md`). Any throw rolls back the status change and the counter together.

## Verify

- [ ] `[M]` 20 parallel approvals against a nearly spent float never push `SpentMinor` above `FloatMinor`.
- [ ] `[M]` A voucher without a tax invoice can never carry VAT (constraint test).
- [ ] `[S]` After replenishment the fund account balance equals the float again.
- [ ] `[S]` A count variance posts once, with an approver different from the counter.
- [ ] `[A]` Split vouchers to the same payee on one day above the limit appear in the review list.

## Pitfalls

- **Posting expenses only at replenishment** → expenses land in the wrong month → post each voucher at approval, dated its voucher date.
- **Claiming VAT on every receipt** → input VAT rejected at audit → only tax invoices.
- **Replenishing by re-adding the float amount** → hides shortages → pay exactly the sum of claimed vouchers.

## Related

`domains/accounting/expense-claims.md` · `domains/accounting/general-ledger.md` · `domains/accounting/period-close.md` · `domains/restaurants/cash-drawer-shifts.md` · `backend/workflows/approvals.md` · `backend/data/concurrency.md`
