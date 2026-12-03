# Expense claims

- **Situation:** "طلب استرداد مصروفات", an employee paid a taxi, hotel or client lunch from their own pocket, travel claims with receipts, mileage, per diem, "عهدة" given to an employee for a trip and settled later, paying claims by bank or with the salary, a receipt claimed twice.
- **Skip when:** a custodian pays small expenses from a company float (`domains/accounting/petty-cash.md`), or salary advances repaid by deduction (`domains/hr/payroll-loans.md`).
- **Decision:** a claim is a document of lines (date, category, amount, currency, receipt, cost centre) that is locked on submit and approved line by line; approval posts the approved lines once (debit expense and, only for a tax invoice in the company's name, input VAT; credit first the employee's open advance, then a reimbursement payable with the employee as party), and payment clears that payable through allocations like any other payable. Categories, limits, per-diem and mileage rates and the pay-with-salary option the owner's policy defines win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Claims with receipts, one approver, paid by bank transfer |
| Standard | Line-level approval, policy limits, advances settled by claims, payment runs or payroll, duplicate receipt checks |
| Advanced | Foreign-currency trips, per diem and mileage tables, corporate cards, receipt reading by AI |

## Rules

### Minimum — always, never cut

- `ExpenseClaims (Id, TenantId, EmployeeId, Number, Status, SubmittedAt, Version, EntryId)` and `ExpenseClaimLines (Id, TenantId, ClaimId, ExpenseDate, CategoryId, Description, VendorKey, Currency, AmountMinor, RateToFunctional, FunctionalMinor, VatMinor, HasTaxInvoice, ReceiptFileId, ReceiptFileHash, CostCentreId, LineStatus, ApprovedMinor)` with `CHECK ("ApprovedMinor" BETWEEN 0 AND "FunctionalMinor")` and `CHECK ("HasTaxInvoice" OR "VatMinor" = 0)`.
- Submitting locks the claim (`Draft` → `Submitted`); any edit after submit returns it to `Draft` and voids decisions (`backend/workflows/approvals.md`); the claimant never approves their own claim.
- Approval posts once, `SourceType = 'ExpenseClaim'`, dated the approval date (or the last expense date, per policy) through `PostDocument` (`domains/accounting/general-ledger.md`): debit each approved line's expense account and cost centre, debit `VatInput` where allowed, credit `EmployeeAdvances` up to the employee's open advance, credit `EmployeeReimbursements` (party `Employee`) for the rest.
- Input VAT only for a tax invoice issued to the company with its tax registration number; a receipt in the employee's name posts the gross to expense (confirm with the owner's accountant).
- Payment clears `EmployeeReimbursements` through `Allocations` with the conditional open-amount decrement (`domains/accounting/accounts-receivable.md` rules, mirrored for payables); paying more than is open → 409 `ALLOCATION_EXCEEDS_OPEN`.
- Validation at the edge: amounts positive integer minor units, `ExpenseDate` not in the future and within the policy window (default 90 days), at most 200 lines, description at most 500 characters → 400 `VALIDATION_FAILED`.
- An employee sees only their own claims; a manager only their reports' claims; another tenant's or another employee's claim id → 404.

### Standard — adds

- Line-level decisions: a rejected line gets `ApprovedMinor = 0` and a reason; a reduced line gets a lower `ApprovedMinor`; only approved amounts post.
- Policy limits per category (meals per day, hotel per night) from dated rows (`backend/data/effective-dating.md`); over-limit lines need a reason and the next approval level.
- Receipt required above a threshold (default 100.00 EGP); the same file hash, or the same vendor, date and amount, on another claim of any employee → flagged `PossibleDuplicate` for the approver.
- Advances: `EmployeeAdvances` paid by bank (debit advances, credit Bank) with the employee as party; a claim settles the advance first; an unspent advance is returned in cash or deducted from salary only with the employee's signed consent and per the owner's policy (`domains/hr/payroll-loans.md`).
- Payment by bank in a payment run (`domains/accounting/accounts-payable.md`) or through payroll as a non-salary reimbursement line; whether a reimbursement or an allowance without receipts is taxable income is for the accountant to confirm (`domains/hr/income-tax-egypt.md`).
- The entry is dated the approval day by default, so it lands in an open period; with the "last expense date" policy a closed month follows `domains/accounting/period-close.md` (422 `PERIOD_CLOSED`, or the first open day when the owner chose it). The expense dates stay on the lines for reports.

### Advanced — adds

- Foreign-currency lines store the rate actually charged (card statement) or the rate on the expense date (`domains/accounting/multi-currency.md`); reimbursement is in the functional currency.
- Mileage = kilometres × dated rate; per diem = days × dated rate per city band; both computed in integers.
- Receipt reading proposes lines (`ai/document-extraction.md`); the employee confirms and the approver still approves.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Claim of 3,000.00, employee holds an open advance of 2,000.00 | Credit `EmployeeAdvances` 2,000.00 and `EmployeeReimbursements` 1,000.00; only 1,000.00 is paid |
| Claim of 1,200.00 against an advance of 2,000.00 | Advance reduced to 800.00 open; nothing payable; the 800.00 is returned or deducted per policy |
| Hotel 3,420.00 with a tax invoice to the company | 3,000.00 expense, 420.00 `VatInput` (rate from the dated tax table) |
| Same taxi receipt photo in two employees' claims | Second flagged `PossibleDuplicate`; the approver must decide with a reason |
| Manager approves 2 of 3 lines | Posted total = the two lines' `ApprovedMinor`; the third shows its rejection reason |
| Employee edits a line after the manager approved | Claim back to `Draft`; approvals voided; the edit is audited |
| Old rows: claims paid from a spreadsheet before go-live | Open unpaid ones imported as opening payable items per employee (`domains/accounting/opening-balances-migration.md`) |
| Data at 100×: 8,000 claims a month, 60k lines | Approver queue keyset-paged on `(TenantId, Status, SubmittedAt, Id)`; duplicate check by index on `(TenantId, ReceiptFileHash)` and `(TenantId, VendorKey, ExpenseDate, AmountMinor)` |
| Employee opens `/claims/<id>` of a colleague, or of another tenant | 404 `CLAIM_NOT_FOUND`; no difference between "exists" and "not yours" |
| Twice / parallel: two approvers approve the final step at once | Conditional status update: one posts the entry (unique source key), the other gets 409 `CLAIM_STATE_CONFLICT` |
| Twice / parallel: payment run and a manual transfer pay the same claim | Allocation decrement on the payable: the second gets 409 `ALLOCATION_EXCEEDS_OPEN`; the bank call carries an idempotency key per payment (`backend/reliability/idempotency.md`) |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PostApprovedClaim(Tx: TTx, TenantId: string, ClaimId: string, OnDate: string) {
  const [Claim] = await Tx.update(ExpenseClaims).set({ Status: "Approved" })
    .where(and(eq(ExpenseClaims.TenantId, TenantId), eq(ExpenseClaims.Id, ClaimId), eq(ExpenseClaims.Status, "Submitted")))
    .returning({ Id: ExpenseClaims.Id, EmployeeId: ExpenseClaims.EmployeeId })
  if (!Claim) throw new AppError("CLAIM_STATE_CONFLICT", 409)
  const Lines = await Tx.select().from(ExpenseClaimLines)
    .where(and(eq(ExpenseClaimLines.TenantId, TenantId), eq(ExpenseClaimLines.ClaimId, ClaimId), gt(ExpenseClaimLines.ApprovedMinor, 0n)))
  const Total = Lines.reduce((S, L) => S + L.ApprovedMinor, 0n)
  if (Total === 0n) return null
  const M = await MappedAccounts(Tx, TenantId, ["VatInput", "EmployeeAdvances", "EmployeeReimbursements"])
  const OpenAdvance = await LockEmployeeAdvance(Tx, TenantId, Claim.EmployeeId)
  const FromAdvance = OpenAdvance < Total ? OpenAdvance : Total
  const Party = { PartyType: "Employee", PartyId: Claim.EmployeeId }
  const Entry = [
    ...Lines.flatMap((L) => {
      const Vat = L.ApprovedMinor === L.FunctionalMinor ? L.VatMinor : 0n
      return [
        { AccountId: CategoryAccount(L.CategoryId), CostCentreId: L.CostCentreId, DebitMinor: L.ApprovedMinor - Vat, CreditMinor: 0n },
        ...(Vat > 0n ? [{ AccountId: M.VatInput, CostCentreId: null, DebitMinor: Vat, CreditMinor: 0n }] : []),
      ]
    }),
    ...(FromAdvance > 0n ? [{ AccountId: M.EmployeeAdvances, CostCentreId: null, DebitMinor: 0n, CreditMinor: FromAdvance, ...Party }] : []),
    ...(Total > FromAdvance ? [{ AccountId: M.EmployeeReimbursements, CostCentreId: null, DebitMinor: 0n, CreditMinor: Total - FromAdvance, ...Party }] : []),
  ]
  return PostDocument(Tx, TenantId, { Type: "ExpenseClaim", Id: ClaimId, Purpose: "Approve", Date: OnDate }, Entry)
}
```

`LockEmployeeAdvance` locks the employee's advance open items (`FOR UPDATE`, by id) and returns their open total, then the settlement writes allocations against them in the same transaction, so two claims cannot consume the same advance. A reduced line claims no VAT, since the tax invoice no longer matches the approved amount; the accountant can split it explicitly. `CategoryAccount` resolves through the tenant's category table, prefetched in one query. `PostApprovedClaim` is called by the last approval step (`backend/workflows/approvals.md`), so the claim is still `Submitted`; the conditional update is what makes a second approver get 409. `MappedAccounts` reads `AccountMappings` for the roles with the tenant filter and throws 422 `ACCOUNT_MAPPING_MISSING`.

## Verify

- [ ] `[M]` A claimant cannot approve their own claim through any endpoint.
- [ ] `[M]` Approving the same claim twice in parallel yields one entry.
- [ ] `[S]` After settlement, the employee's ledger balance equals open advances minus unpaid reimbursements.
- [ ] `[S]` A receipt reused on another claim is flagged.
- [ ] `[A]` A USD hotel line converts at the stored rate and the reimbursement matches the card statement.

## Pitfalls

- **Expense posted at payment time** → expenses fall in the month someone paid, not when incurred → post at approval.
- **Advance and claim kept as unrelated balances** → employees paid while still owing their advance → settle the advance first.
- **VAT claimed on receipts in the employee's name** → input VAT rejected at audit → company tax invoices only.

## Related

`domains/accounting/petty-cash.md` · `domains/accounting/accounts-payable.md` · `backend/workflows/approvals.md` · `domains/hr/payroll-loans.md` · `domains/hr/income-tax-egypt.md` · `ai/document-extraction.md`
