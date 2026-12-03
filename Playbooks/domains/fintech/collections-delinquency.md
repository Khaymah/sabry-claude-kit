# Collections and delinquency

- **Situation:** borrowers late on installments: days past due (DPD), buckets 1–30 / 31–60 / 61–90 / 90+, portfolio at risk (PAR30), collector queues, promise to pay, calls and WhatsApp reminders within allowed hours, sweeping the wallet on the due date, restructuring, provisioning, write-off and later recoveries, "العميل متأخر ٤٥ يوم", "المحصل اعفى الغرامة من غير صلاحية".
- **Skip when:** subscription renewals that failed (`domains/billing/dunning.md`); a B2B customer's aging report on invoices (`domains/accounting/accounts-receivable.md`). Late fees and payment allocation themselves are `domains/fintech/installments.md`; the overdue freeze on the limit is `domains/fintech/credit-limits.md`.
- **Decision:** delinquency is derived, not typed: the end-of-day run computes each loan's DPD from its oldest unpaid installment against the closing business date and stores a daily snapshot and bucket; collection work is a case per loan with an append-only action log, contact rules enforced on the server, waivers and write-offs as permissioned, balanced journals, and recoveries after write-off posted to their own income account. Bucket edges, provisioning rates, contact hours, restructuring rules and write-off thresholds are dated configuration confirmed with the owner's compliance officer and lawyer against current CBE/FRA rules; names and codes the project uses win, while derived DPD, balanced journals and permission checks stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A daily overdue list and manual follow-up by staff |
| Standard | DPD snapshots, buckets, collector queues, promises to pay, wallet sweep, waivers, write-off |
| Advanced | Provisioning per bucket, collection agencies, legal stage, restructuring staging, vintage and roll-rate reports |

## Rules

### Minimum — always, never cut

- DPD = business date − the `DueDate` of the oldest installment with `PaidMinor < AmountMinor`, 0 when none; computed by the end-of-day `AgeDelinquency` step (`domains/fintech/end-of-day-cutoffs.md`) into `LoanDelinquency (TenantId, LoanId, AsOfDate, Dpd, Bucket, OverdueMinor)`, unique `(TenantId, LoanId, AsOfDate)`. Nobody edits DPD by hand.
- A payment changes DPD from the next snapshot; screens show "as of" the snapshot date plus payments since.
- Allocation of a payment follows `domains/fintech/installments.md` (oldest installment first, interest before principal inside it, fees after the installment is cleared) unless the contract states another order; collectors cannot choose it per payment.
- A fee waiver or interest waiver is a journal (Dr `FeeRevenue` or `InterestIncome`, Cr the receivable) referencing the case, needing `Collections.Waive` up to the collector's authority amount; above it is `403 WAIVER_ABOVE_AUTHORITY`. Fees are never deleted.
- Contact rules are server-side: allowed hours in `Africa/Cairo`, maximum attempts per day per channel, and who may be contacted (borrower, guarantor with consent). A message outside them is not sent, it is rescheduled (`domains/messaging/notifications.md`). Messages to anyone but the borrower never state the debt amount.
- Every query of cases, snapshots and actions filters by `TenantId`; collectors see only cases assigned to them or their team.

### Standard — adds

- Buckets from a dated `DelinquencyBuckets (FromDays, ToDays, Name, EffectiveFrom)` table; bucket moves are written as rows for roll-rate reports.
- `CollectionCases (LoanId, Status, AssignedTo, NextActionAt)` opened when DPD first exceeds the product's threshold, closed when DPD returns to 0; one open case per loan (partial unique).
- `CollectionActions (CaseId, Kind, Channel, Outcome, ActorId, At)` insert-only: calls, messages, visits.
- Promise to pay: `PromisesToPay (CaseId, AmountMinor, DueDate, Status)`, one open per case (partial unique). If the Cairo date passes `DueDate` and payments since creation are below the amount, the EOD step marks it `Broken` and escalates.
- Wallet sweep on the due date (only with consent stored in the contract, only from an `Active` wallet): debit `LEAST(Available, Overdue)` with one conditional `UPDATE` on the wallet, then allocate; idempotent per `(LoanId, BusinessDate)`.
- Write-off after the product's DPD threshold with two approvers: journal Dr `LoanLossAllowance` Cr `LoanReceivable` for outstanding principal; accrued interest stops; the loan stays collectable as `WrittenOff`. A later payment is Dr cash Cr `Recoveries`, never re-opening the receivable.
- Identity-level block: any loan of the same identity (national ID hash) at 30+ DPD refuses new credit for every account of that person (`domains/fintech/loan-origination-scoring.md`).
- Changing the borrower's phone or address during collection needs OTP to the old number or a branch visit, and both contacts are kept on the case.

### Advanced — adds

- PAR30 = outstanding principal of loans whose snapshot `Dpd > 30` × 10,000 / all outstanding principal, an integer in basis points per branch and product, computed from the snapshot date's rows, never from live balances.
- Monthly provisioning: target allowance per bucket from dated rates (IFRS 9 staging where the regulator requires it); post only the difference to the current allowance.
- Restructured loans carry `RestructuredAt` and stay flagged for the dated observation period; their DPD restarts on the new schedule (`domains/fintech/installments.md` reschedule) but reports show the flag.
- Assignment to an external agency exports only what the agreement allows; agency collections arrive as payments with an agency reference, and commission is computed on recovered amounts.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Installments due Mar 1 (unpaid) and Apr 1 (paid in advance) on business date Apr 15 | DPD 45 from the oldest unpaid installment; bucket 31–60 |
| Partial payment leaves 0.01 EGP unpaid on the oldest installment | Still overdue by the rule; the product's tolerance row (if the owner sets one) is the only way to treat it as paid, and it is applied the same way for everyone |
| Payment arrives at 00:10 after the cut-over, before EOD ageing of the closed date finishes | The closed date's snapshot uses the closed date's state; the payment reduces DPD in the next snapshot |
| Promise to pay 1,000.00 by Thursday; customer pays 600.00 | Promise `Broken` after Thursday (Cairo date); case escalates; the 600.00 is allocated normally |
| Collector waives 300.00 with an authority of 200.00 | `403 WAIVER_ABOVE_AUTHORITY`; no journal |
| Reminder scheduled at 22:30 Cairo with allowed hours 09:00–21:00 | Not sent; rescheduled to 09:00 next allowed day |
| Payment on a written-off loan | Posted to `Recoveries`; loan stays `WrittenOff`, `RecoveredMinor` rises; bureau status updated by the monthly file |
| Attacker takes over the borrower's account and changes the phone to hide reminders, or the borrower opens a second account to borrow again | Phone change requires OTP to the old number; new credit refused for every account of the identity at 30+ DPD |
| Replayed payment webhook, or a collector rounding a partial waiver to leave a piaster | `ProcessedWebhooks` dedupe: one allocation; waivers are exact amounts validated as positive integers up to the open fee |
| Collector of team A opens a case of team B or of another tenant | `404 CASE_NOT_FOUND`; scope from the session, `TenantId` in every query |
| Data at 100×: 2M active loans, 150,000 in arrears | Ageing is one set-based `INSERT … SELECT` per batch of 1,000 loans (the EOD batch size) using the partial index `(PlanId, DueDate) WHERE "PaidMinor" < "AmountMinor"` on `Installments`; queues keyset-paged on `(TenantId, AssignedTo, NextActionAt, Id)` |
| Twice / parallel: EOD ageing re-run for the same date, or two collectors logging a promise at once | Unique `(TenantId, LoanId, AsOfDate)` makes ageing an upsert of the same values; partial unique on open promises admits one, the other gets `409 PROMISE_ALREADY_OPEN` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function AgeLoans(Tx: TTx, TenantId: string, AsOfDate: string, AfterLoanId: string, Limit: number) {
  return Tx.execute<{ LoanId: string }>(sql`
    WITH "Batch" AS (
      SELECT "Id", "PlanId" FROM "Loans"
      WHERE "TenantId" = ${TenantId} AND "Status" = 'Disbursed' AND "Id" > ${AfterLoanId}
      ORDER BY "Id" LIMIT ${Limit}
    ), "Agg" AS (
      SELECT B."Id" AS "LoanId",
             COALESCE(${AsOfDate}::date - MIN(I."DueDate"), 0) AS "Dpd",
             COALESCE(SUM(I."AmountMinor" - I."PaidMinor"), 0) AS "OverdueMinor"
      FROM "Batch" B
      LEFT JOIN "Installments" I ON I."PlanId" = B."PlanId" AND I."PaidMinor" < I."AmountMinor" AND I."DueDate" < ${AsOfDate}::date
      GROUP BY B."Id"
    )
    INSERT INTO "LoanDelinquency" ("TenantId", "LoanId", "AsOfDate", "Dpd", "Bucket", "OverdueMinor")
    SELECT ${TenantId}, A."LoanId", ${AsOfDate}::date, A."Dpd", K."Name", A."OverdueMinor"
    FROM "Agg" A
    LEFT JOIN LATERAL (
      SELECT "Name" FROM "DelinquencyBuckets"
      WHERE "TenantId" = ${TenantId} AND A."Dpd" BETWEEN "FromDays" AND "ToDays"
        AND "EffectiveFrom" = (SELECT MAX("EffectiveFrom") FROM "DelinquencyBuckets" WHERE "TenantId" = ${TenantId} AND "EffectiveFrom" <= ${AsOfDate}::date)
    ) K ON true
    ON CONFLICT ("TenantId", "LoanId", "AsOfDate") DO UPDATE SET "Dpd" = EXCLUDED."Dpd", "Bucket" = EXCLUDED."Bucket", "OverdueMinor" = EXCLUDED."OverdueMinor"
    RETURNING "LoanId"`)
}

export async function SweepWallet(Tx: TTx, TenantId: string, WalletId: string, LoanId: string, OverdueMinor: bigint, Key: string) {
  if (OverdueMinor <= 0n) return 0n
  const [Wallet] = await Tx.select({ Balance: Wallets.Balance, Held: Wallets.Held, Status: Wallets.Status }).from(Wallets)
    .where(and(eq(Wallets.Id, WalletId), eq(Wallets.TenantId, TenantId))).for("update")
  if (!Wallet) throw new AppError("WALLET_NOT_FOUND", 404)
  if (Wallet.Status !== "Active") return 0n
  const [Done] = await Tx.select({ Amount: LedgerEntries.Amount }).from(LedgerEntries)
    .where(and(eq(LedgerEntries.TenantId, TenantId), eq(LedgerEntries.WalletId, WalletId), eq(LedgerEntries.IdempotencyKey, Key)))
  if (Done) return -Done.Amount
  const Available = Wallet.Balance - Wallet.Held
  const Taken = Available < OverdueMinor ? Available : OverdueMinor
  if (Taken <= 0n) return 0n
  const [Row] = await Tx.update(Wallets).set({ Balance: sql`${Wallets.Balance} - ${Taken}` })
    .where(and(eq(Wallets.Id, WalletId), eq(Wallets.TenantId, TenantId), sql`${Wallets.Balance} - ${Wallets.Held} >= ${Taken}`))
    .returning({ BalanceAfter: Wallets.Balance })
  if (!Row) throw new AppError("INSUFFICIENT_FUNDS", 409)
  await Tx.insert(LedgerEntries).values({ TenantId, WalletId, Amount: -Taken, BalanceAfter: Row.BalanceAfter, IdempotencyKey: Key, ReferenceType: "LoanSweep", ReferenceId: LoanId })
  return Taken
}
```

The ageing step starts from the nil UUID and calls `AgeLoans` with the largest returned `LoanId` (`RETURNING` has no order) until it returns no rows, storing that cursor in `EodSteps`; ran on PostgreSQL 16 with untyped parameters: DPD 45, bucket 31–60, a re-run leaves one row per loan. A `Frozen` or `Closed` wallet is never swept (`domains/fintech/wallets.md`). The sweep key is `sweep:<LoanId>:<BusinessDate>`, unique on `LedgerEntries (TenantId, WalletId, IdempotencyKey)`, and the wallet row lock makes a parallel sweep wait and then find it. The caller allocates `Taken` through `domains/fintech/installments.md` and posts the journal Dr `CustomerWallet` Cr `LoanReceivable` / `InterestIncome`.

Other stacks: set-based ageing per batch, and a sweep bounded by available balance in one statement.

## Verify

- [ ] `[M]` DPD for a seeded loan equals business date minus the oldest unpaid due date; no endpoint can set it.
- [ ] `[M]` A waiver above authority returns `403` and posts nothing.
- [ ] `[M]` A reminder at 22:30 Cairo is rescheduled, not sent.
- [ ] `[S]` Ageing run twice for one date leaves one snapshot row per loan.
- [ ] `[S]` A payment on a written-off loan credits `Recoveries` and leaves the receivable at zero.
- [ ] `[A]` Monthly provisioning posts only the difference to the allowance.

## Pitfalls

- **A `DaysLate` column incremented nightly** → misses or double-counts on a skipped or re-run night → derive from due dates and the business date.
- **Deleting late fees to "forgive" them** → revenue and audit trail wrong → waiver journal with authority.
- **Sweeping the full balance including held funds** → card authorisations fail → `Balance - Held`.
- **Debt details in a message to a guarantor or relative** → privacy and conduct breach → amount only to the borrower.

## Related

`domains/fintech/installments.md` · `domains/fintech/credit-limits.md` · `domains/fintech/end-of-day-cutoffs.md` · `domains/fintech/microfinance-loans.md` · `domains/fintech/wallets.md` · `domains/messaging/notifications.md` · `backend/auth/rbac.md` · `backend/data/audit-log.md`
