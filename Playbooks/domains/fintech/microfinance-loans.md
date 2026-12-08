# Microfinance loans

- **Situation:** a microfinance company or NGO ("تمويل متناهي الصغر") lending small amounts to individuals or solidarity groups: weekly or monthly repayments, loan officers collecting cash in the field, admin fee and credit-life insurance deducted at disbursement, group guarantee, next cycle bigger than the last, branch and officer portfolios, "المندوب استلم الفلوس ومسجلهاش".
- **Skip when:** consumer credit at checkout (`domains/fintech/credit-limits.md`, `domains/fintech/installments.md`); employee salary loans (`domains/hr/payroll-loans.md`). The schedule arithmetic is `domains/fintech/interest-schedules.md`; scoring and approval `domains/fintech/loan-origination-scoring.md`; arrears and write-off `domains/fintech/collections-delinquency.md`.
- **Decision:** a microfinance loan is a `Loans` row whose repayment schedule is a stored `Plans` + `Installments` set (`domains/fintech/installments.md`), disbursed once by a guarded `Approved → Disbursed` transition that posts one balanced journal (receivable, net cash out, fee, insurance), with group loans disbursed all-or-none, and every field cash collection recorded as a numbered, device-deduplicated receipt posted to the officer's own cash account until deposited. Loan-size ceilings, fee and rate disclosure, i-Score reporting and provisioning are dated rows confirmed with the owner's compliance officer against current FRA rules; codes and names the project uses win, while balanced journals, idempotent disbursement and receipts, and branch scoping stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Individual loans, branch cash, a few officers, monthly installments |
| Standard | Group loans, field collection app, weekly schedules, cycles, insurance, officer cash control |
| Advanced | Offline-first collection, wallet disbursement and repayment, credit-bureau reporting, Islamic (Murabaha) products, many branches |

## Rules

### Minimum — always, never cut

- `Loans (Id, TenantId, BranchId, OfficerId, CustomerId, GroupId, ProductId, Cycle, PrincipalMinor, UpfrontFeeMinor, InsuranceMinor, NetDisbursedMinor, PlanId, Status, Version)` with `CHECK ("NetDisbursedMinor" = "PrincipalMinor" - "UpfrontFeeMinor" - "InsuranceMinor" AND "NetDisbursedMinor" > 0)`. Status: `Applied → Approved → Disbursed → Closed`, plus `Cancelled` (before disbursement) and `WrittenOff`.
- The schedule is generated on the gross principal at approval (`domains/fintech/interest-schedules.md`) and stored; the upfront fee is not interest and is not spread into installments, unless the product says so.
- Disbursement journal, posted once with `Journals` key `(TenantId, 'Loan', LoanId, 'Disburse')`: Dr `LoanReceivable` principal; Cr the channel (`BranchCash`, `BankSafeguard` or the customer's wallet) net; Cr `FeeRevenue` fee; Cr `InsurancePayable` premium (`domains/fintech/wallet-double-entry.md`, these kinds added to its list).
- The transition is `UPDATE … SET "Status" = 'Disbursed' WHERE "Id" = $1 AND "TenantId" = $2 AND "Status" = 'Approved'`; no row is `409 LOAN_NOT_DISBURSABLE`. A wallet disbursement is credited in the same transaction; one that leaves the system (bank transfer, agent cash) is an Outbox job after commit (`backend/reliability/background-jobs.md`), never inside the transaction.
- Approver differs from the officer who created the application (maker-checker, `backend/auth/rbac.md`); a self-approval is `403 FORBIDDEN_SELF_APPROVAL`.
- Officers and branch staff see only their branch's loans; a loan id from another branch or tenant is `404 LOAN_NOT_FOUND`.
- Ceilings per loan and per customer, required documents, rate and fee disclosure (an effective-rate statement in Arabic on the contract), and whether the product is interest-based or Murabaha (a **product decision** for the owner and their Sharia adviser) are dated `LendingRules` rows.

### Standard — adds

- Group loans: each member has an own `Loans` row with the same `GroupId`; disbursement locks all members `ORDER BY "Id"` and disburses all or none. A member who cannot be disbursed blocks the group until staff remove them and re-approve the rest.
- Group guarantee: when a member misses, a peer's payment toward that member's installment is a payment on the member's loan with `PayerId` set; debt is never moved to the payer's loan.
- Next cycle: only after the previous loan is `Closed`, with its worst days-past-due under the product's threshold; amount at most the previous principal times the product's step (stored on the product row).
- Field collection: `CashReceipts (Id, TenantId, BranchId, OfficerId, LoanId, AmountMinor, ClientRef, ReceiptNo, CollectedAt)` unique `(TenantId, ClientRef)`, `ClientRef` a UUID generated on the device once per receipt; `ReceiptNo` from `NextNumber` per officer (`backend/data/ids-and-numbers.md`). Journal Dr `OfficerCash` (owner = officer) Cr allocation per `domains/fintech/installments.md` (interest to `InterestIncome`, principal to `LoanReceivable`).
- The borrower gets an SMS with amount, receipt number and remaining balance for every receipt, so an unrecorded collection is noticed by the borrower.
- Daily officer deposit: Dr `BankSafeguard` or `BranchCash` Cr `OfficerCash`; a cash-in-hand ceiling per officer blocks new receipts above it (`409 OFFICER_CASH_LIMIT`) until deposit; a shortage stays on `OfficerCash` and alerts the branch manager.
- Credit-life insurance: death or disability of the borrower closes the remaining balance against `InsuranceReceivable`, by a journal referencing the claim, never by deleting installments.

### Advanced — adds

- Offline collection: the app queues receipts with their `ClientRef` and sync uploads are idempotent; a receipt older than the configured offline window needs branch approval.
- Monthly credit-bureau files (i-Score) are generated from stored loan snapshots on the reporting date; the format and deadline are dated rows confirmed with compliance.
- Murabaha products store the asset purchased, cost and fixed margin; there is no rate, no compounding, and late charges go to the account the product names (often charity), all set by the owner's adviser.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Principal 5,000.00, fee 2% (100.00), insurance 0.5% (25.00) | Net 4,875.00 paid out; receivable 5,000.00; journal sums to zero; schedule on 5,000.00 |
| Group of five, one member's national ID fails verification on disbursement day | Nobody is disbursed; group stays `Approved`; staff remove the member and re-approve the four |
| Officer's phone syncs the same offline receipt twice | Unique `(TenantId, ClientRef)`: one receipt, one journal; the second upload returns the first receipt number |
| Borrower pays 300.00 to the officer and the same installment through Fawry the same day | Both are payments; the second overflows to the next installment or, past the loan total, to `409` / wallet credit per `domains/fintech/installments.md` |
| Officer creates fictitious borrowers and approves them through a friend at the branch | Approver must differ from the creator and, above the product threshold, be the branch manager; disbursement only to the borrower's verified wallet or in person against national ID; ghost loans surface as first-installment defaults per officer |
| Attacker takes over a borrower's wallet before disbursement, or splits one person's borrowing across two groups and branches | Wallet details changed within the cooling period are not used (`domains/fintech/payouts.md`); one active loan per product per national ID hash in the tenant across groups and branches |
| Replay: the disbursement request is sent twice | Guarded status update plus the journal's unique key: one disbursement; the retry returns the first result |
| Officer of branch A opens a loan or receipt of branch B, or of another tenant | `404 LOAN_NOT_FOUND`; every query carries `TenantId` and the branch scope from the session |
| Weekly 5,000.00 over 16 weeks flat | Principal 312.50 × 16; interest per `domains/fintech/interest-schedules.md` with the remainder on the last week |
| Data at 100×: 300,000 active loans, 40,000 receipts on a market day | Receipts are single-row inserts plus one journal; officer dashboards read `(TenantId, OfficerId, Status)`; the daily officer cash report is one grouped query on `(OfficerId, BusinessDate)` |
| Twice / parallel: two branch staff disburse the same group at the same moment | Both lock members in `Id` order; the second sees `Disbursed` and gets `409 LOAN_NOT_DISBURSABLE`; one journal per member |
| Loans migrated from spreadsheets with schedules that do not sum | Imported as issued with an opening journal; listed for review, never regenerated |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Loans = pgTable("Loans", {
  ...BaseColumns,
  BranchId: uuid("BranchId").notNull(),
  OfficerId: uuid("OfficerId").notNull(),
  CustomerId: uuid("CustomerId").notNull(),
  GroupId: uuid("GroupId"),
  Currency: text("Currency").notNull(),
  PrincipalMinor: bigint("PrincipalMinor", { mode: "bigint" }).notNull(),
  UpfrontFeeMinor: bigint("UpfrontFeeMinor", { mode: "bigint" }).notNull(),
  InsuranceMinor: bigint("InsuranceMinor", { mode: "bigint" }).notNull(),
  NetDisbursedMinor: bigint("NetDisbursedMinor", { mode: "bigint" }).notNull(),
  Status: text("Status").notNull(),
}, (T) => [check("LoansNet", sql`${T.NetDisbursedMinor} = ${T.PrincipalMinor} - ${T.UpfrontFeeMinor} - ${T.InsuranceMinor} AND ${T.NetDisbursedMinor} > 0`)])

export async function DisburseGroup(TenantId: string, BranchId: string, GroupId: string, BusinessDate: string) {
  return db.transaction(async (Tx) => {
    const Members = await Tx.select().from(Loans)
      .where(and(eq(Loans.TenantId, TenantId), eq(Loans.BranchId, BranchId), eq(Loans.GroupId, GroupId), ne(Loans.Status, "Cancelled")))
      .orderBy(Loans.Id).for("update")
    if (!Members.length) throw new AppError("LOAN_NOT_FOUND", 404)
    if (Members.some((M) => M.Status !== "Approved")) throw new AppError("LOAN_NOT_DISBURSABLE", 409)
    for (const M of Members) {
      await Tx.update(Loans).set({ Status: "Disbursed" })
        .where(and(eq(Loans.Id, M.Id), eq(Loans.TenantId, TenantId), eq(Loans.Status, "Approved")))
      const Receivable = await AccountOf(Tx, TenantId, "LoanReceivable", M.Currency, M.CustomerId)
      const Wallet = await AccountOf(Tx, TenantId, "CustomerWallet", M.Currency, M.CustomerId)
      const Fee = await AccountOf(Tx, TenantId, "FeeRevenue", M.Currency)
      const Insurance = await AccountOf(Tx, TenantId, "InsurancePayable", M.Currency)
      const JournalId = await PostJournal(Tx, TenantId, { Kind: "Disburse", ReferenceType: "Loan", ReferenceId: M.Id, BusinessDate }, [
        { AccountId: Receivable, AmountMinor: M.PrincipalMinor },
        { AccountId: Wallet, AmountMinor: -M.NetDisbursedMinor },
        { AccountId: Fee, AmountMinor: -M.UpfrontFeeMinor },
        { AccountId: Insurance, AmountMinor: -M.InsuranceMinor },
      ].filter((L) => L.AmountMinor !== 0n))
      if (!JournalId) continue
      await CreditWallet(Tx, TenantId, M.CustomerId, M.Currency, M.NetDisbursedMinor, "LoanDisbursement", M.Id)
    }
    return Members.map((M) => M.Id)
  })
}
```

`PostJournal` is `domains/fintech/wallet-double-entry.md`; `AccountOf` and `CreditWallet` are defined once in `domains/fintech/wallet-double-entry.md`; `BusinessDate` comes from `domains/fintech/end-of-day-cutoffs.md`. Zero fee or insurance lines are dropped before posting. Disbursing to a bank account instead credits `PayoutClearing` and enqueues the transfer.

Other stacks: lock the group in id order, one journal per member, one transaction for the group.

## Verify

- [ ] `[M]` Disbursing an approved loan twice posts one journal and pays out once.
- [ ] `[M]` The officer who created an application cannot approve it.
- [ ] `[M]` Staff of another branch get `404` for a loan id.
- [ ] `[S]` A group with one unapproved member disburses nobody.
- [ ] `[S]` The same offline receipt uploaded three times creates one receipt and one SMS.
- [ ] `[A]` The i-Score file for a month is identical when regenerated from the stored snapshot.

## Pitfalls

- **Disbursing the net amount as the principal** → interest and receivable understated, books never tie → receivable is gross, fee and insurance are separate credits.
- **Officer cash posted straight to the bank account** → shortages vanish → `OfficerCash` per officer until deposited.
- **Moving a defaulter's debt onto the group members' loans** → wrong contracts and credit reports → peer payments on the defaulter's loan.
- **Receipt ids from the device clock or a local counter** → duplicates after reinstall → device UUID for dedupe, server number for display.

## Related

`domains/fintech/interest-schedules.md` · `domains/fintech/installments.md` · `domains/fintech/loan-origination-scoring.md` · `domains/fintech/collections-delinquency.md` · `domains/fintech/wallet-double-entry.md` · `domains/fintech/kyc-onboarding.md` · `backend/auth/rbac.md` · `backend/data/ids-and-numbers.md`
