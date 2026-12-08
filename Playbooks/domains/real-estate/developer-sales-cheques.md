# Developer sales cheques

- **Situation:** a developer collects a buyer's whole post-dated cheque schedule at contract signing (استلام الشيكات / كشف الشيكات): 20–40 cheques matched to installments, vault custody, deposit slips per bank before maturity (حافظة ايداع), bounced cheques (شيك مرتجع) and the bank's return memo, redeposit or replacement, cheques returned on reschedule, early payment or cancellation, third-party drawers; "الشيك اتودع وهو متسدد كاش", "العميل عايز شيكاته بعد اعادة الجدولة".
- **Skip when:** buyers pay installments online or by transfer and no cheques are taken; the general cheque register and its accounting are `domains/accounting/cheques-post-dated.md`, and installment allocation is `domains/real-estate/payment-plans.md`. This file adds the developer's schedule, custody and deposit routine.
- **Decision:** there is one cheque register: payment-plans' `Cheques` rows, which are the `ChequesReceived` register of the accounting playbook when books are kept (`Received` = `InHand`), each linked to one installment; a schedule is accepted at signing only if every installment's cheques sum exactly to it with the due date as cheque date, a cheque goes to the bank only through a deposit batch it joins by a guarded update, and a cheque whose installment was paid otherwise, rescheduled or cancelled is pulled before it can be deposited. Lead days, tolerances, drawer rules and codes the owner or the accountant states win over these defaults; one register, guarded moves, integer piasters and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Cheques recorded per installment, deposited and cleared by hand |
| Standard | Schedule validation at signing, vault custody, deposit batches per bank, bounce handling, pulls on reschedule or early payment |
| Advanced | Bank collection files or APIs, cheque images, legal-case tracking for bounced cheques |

## Rules

### Minimum — always, never cut

- One register: `Cheques (TenantId, PlanId, InstallmentId, BankCode, Number, DrawerAccountNo, DrawerName, DrawerPartyId, AmountMinor, DueDate date, Status, Attempt, Custody, DepositBatchId, Version)` with the transitions of `domains/real-estate/payment-plans.md` (`Received → Deposited → Cleared | Bounced | Returned`, `Received → Replaced | Returned`, `Cleared → Bounced`) and, after a bounce, `Bounced → Deposited` (redeposit, `Attempt + 1`), `Replaced` or `Returned`. Never a second cheque table beside the accounting one.
- Unique `(TenantId, BankCode, Number, DrawerAccountNo)` after normalising digits (Arabic-Indic to Latin, spaces removed); a duplicate is `409 CHEQUE_DUPLICATE`.
- Schedule check at signing, in the signing transaction: for each installment, the sum of its non-returned cheques equals its `AmountMinor`, and each cheque's `DueDate` equals the installment's (or within the owner's tolerance days); any mismatch → `400 VALIDATION_FAILED` with every bad row; nothing saved. The maintenance-deposit cheque belongs to the `Maintenance` installment only.
- Only `Cleared` pays an installment (`ClearCheque` in `domains/real-estate/payment-plans.md`); `Received` and `Deposited` change nothing on the plan.
- Every move is a guarded `UPDATE … WHERE "Status" = <expected>`; no row → `409 CHEQUE_STATE_CONFLICT`. A cheque row is never deleted.
- Every read and write filters `TenantId`; a buyer sees only cheques of his own contracts.

### Standard — adds

- Drawer: the buyer or a co-buyer by default; a third-party drawer (company, relative) needs an approval recorded on the cheque, else `409 CHEQUE_DRAWER_NOT_APPROVED`.
- Custody moves (`Vault`, `Branch`, `Courier`, `Bank`, `Legal`, `ReturnedToBuyer`) are rows with the user who took the cheque; the buyer receives a signed receipt listing every cheque number and amount (`backend/files/pdf-generation.md`).
- Deposit batches `ChequeDepositBatches (TenantId, BankAccountId, Number, DepositDate, Status)`, `Draft → Sent → Closed`: the proposal lists `Received` cheques whose `DueDate` falls within the bank's lead working days (`backend/data/working-days-holidays-calendar.md`); a cheque joins with `SET "DepositBatchId" = $1 WHERE "Status" = 'Received' AND "DepositBatchId" IS NULL`; sending the batch moves all its cheques `Received → Deposited` in one statement and checks the count. Depositing before the cheque date is allowed only into a bank account flagged `CollectsOnMaturity` (the bank holds it and presents it on its date); for any other account `DepositDate ≥ DueDate`, and an earlier deposit is the `409 CHEQUE_NOT_MATURE` rule of `domains/accounting/cheques-post-dated.md`.
- Before sending, a batch drops any cheque whose installment is already paid, rescheduled or cancelled; after sending, such a case waits for the bank: a cleared cheque on a paid installment becomes customer credit for refund.
- Bounce: recorded from the bank's return memo (reason, date, memo attached); the installment re-opens, penalties run from the installment's due date, the buyer is notified (`domains/messaging/notifications.md`). A bounced original stays in custody `Legal` or `Vault` until replaced or settled; it is returned to the buyer only against payment of its amount.
- Reschedule or cancellation: cheques of closed installments are `Replaced` or `Returned` and handed back against a signed receipt, and only after the new cheques are received when the owner requires it; a cheque already `Deposited` blocks it with `409 CHEQUE_IN_CLEARING` (`domains/real-estate/contracts.md`).
- Time limits for presenting a cheque and for legal action on a bounced one are dated rows confirmed with the owner's lawyer; the maturity dashboard warns before any of them passes.

### Advanced — adds

- Bank collection results imported from the bank's file or API and matched by bank, number and amount (`domains/accounting/bank-reconciliation.md`); unmatched lines go to review.
- Front and back cheque images are private attachments; a legal case row tracks the bounced cheque through the lawyer's steps.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 32 quarterly installments of 281,250.00, one cheque typed as 281,520.00 | `400 VALIDATION_FAILED` with `sum_mismatch` on that installment; schedule not saved |
| Installment of 281,250.00 covered by two cheques of 150,000.00 and 131,250.00 | Accepted: the cheques sum to the installment |
| Cheque dated one day before its installment, tolerance 0 | `400 VALIDATION_FAILED` for that row |
| Cheque drawn by the buyer's company without approval | `409 CHEQUE_DRAWER_NOT_APPROVED` |
| Buyer pays installment 7 in cash while its cheque sits in a `Draft` batch | The cheque is removed from the batch and set `Returned`; it is never deposited |
| Same case but the batch was already `Sent` | The cash stays as customer credit; if the cheque clears it is refunded, if it bounces the cash pays the installment |
| Cheque due Sunday, account `CollectsOnMaturity`, lead 1 working day (proposal on day D takes cheques due up to the first working day after D), Friday and Saturday off | First proposed in Thursday's batch; Wednesday's proposal leaves it out |
| Reschedule requested while installment 9's cheque is `Deposited` | `409 CHEQUE_IN_CLEARING` |
| Bounced cheque, buyer asks for it back | Returned only after its amount is paid by another cleared means |
| Buyer portal requests another buyer's cheque id | `404 CHEQUE_NOT_FOUND` |
| Data at 100×: 20,000 contracts × 40 cheques = 800,000 rows | Batch proposal and maturity dashboard on index `(TenantId, Status, DueDate)`; batches send in one statement per batch |
| Twice / parallel: two treasury users add the same cheque to two batches | The guarded update lets one batch take it; the other gets `409 CHEQUE_STATE_CONFLICT` |
| Twice / parallel: "send batch" double-clicked | `Draft → Sent` is guarded; the second gets `409 BATCH_ALREADY_SENT`; cheques move once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function CheckSchedule(Installments: { Id: string; AmountMinor: bigint; DueDate: string }[], Cheques: { Ref: string; InstallmentId: string; AmountMinor: bigint; DueDate: string }[]) {
  const Errors: { Field: string; Code: string }[] = []
  const Sum = new Map<string, bigint>()
  for (const C of Cheques) Sum.set(C.InstallmentId, (Sum.get(C.InstallmentId) ?? 0n) + C.AmountMinor)
  const ById = new Map(Installments.map((I) => [I.Id, I]))
  for (const C of Cheques) {
    const I = ById.get(C.InstallmentId)
    if (!I) Errors.push({ Field: `Cheques.${C.Ref}.InstallmentId`, Code: "unknown" })
    else if (I.DueDate !== C.DueDate) Errors.push({ Field: `Cheques.${C.Ref}.DueDate`, Code: "date_mismatch" })
  }
  for (const I of Installments) if ((Sum.get(I.Id) ?? 0n) !== I.AmountMinor) Errors.push({ Field: `Installments.${I.Id}`, Code: "sum_mismatch" })
  if (Errors.length) throw new AppError("VALIDATION_FAILED", 400, Errors.slice(0, 50))
}

export async function SendBatch(TenantId: string, BatchId: string) {
  return db.transaction(async (Tx) => {
    const [Batch] = await Tx.update(ChequeDepositBatches).set({ Status: "Sent", SentAt: sql`now()` })
      .where(and(eq(ChequeDepositBatches.TenantId, TenantId), eq(ChequeDepositBatches.Id, BatchId), eq(ChequeDepositBatches.Status, "Draft")))
      .returning({ Id: ChequeDepositBatches.Id, Expected: ChequeDepositBatches.ChequeCount })
    if (!Batch) throw new AppError("BATCH_ALREADY_SENT", 409)
    const Moved = await Tx.update(Cheques).set({ Status: "Deposited", Custody: "Bank", Version: sql`${Cheques.Version} + 1` })
      .where(and(eq(Cheques.TenantId, TenantId), eq(Cheques.DepositBatchId, BatchId), eq(Cheques.Status, "Received")))
      .returning({ Id: Cheques.Id })
    if (Moved.length !== Batch.Expected) throw new AppError("CHEQUE_STATE_CONFLICT", 409, { Expected: Batch.Expected, Moved: Moved.length })
    return { Sent: Moved.length }
  })
}
```

When books are kept with the accounting playbook's `OnReceipt` policy, the same transaction posts each cheque's `Deposit:<Attempt>` entry through `PostDocument`. `ChequeCount` is kept by the add and remove calls with relative updates, so a cheque pulled or returned between proposal and sending fails the count and rolls the send back for review. `CheckSchedule` receives every installment the owner collects by cheque, so an installment with no cheque fails too; a delivery installment due "at handover" (`DueDate` null) is left out until its date is set.

## Verify

- [ ] `[M]` A schedule with one wrong amount or date saves nothing and lists every bad row.
- [ ] `[M]` A `Received` or `Deposited` cheque never marks an installment paid.
- [ ] `[S]` A cheque whose installment was paid in cash cannot be sent in a batch.
- [ ] `[S]` 10 parallel "add to batch" calls on one cheque leave it in exactly one batch.
- [ ] `[A]` A bank result file imported twice clears each cheque once.

## Pitfalls

- **Separate cheque tables for sales and accounting** → the books and the plan disagree on what cleared → one register.
- **Returning cheques on reschedule before new ones arrive** → buyer leaves with no security for the debt → owner's order of steps.
- **Depositing by due-date list without checking the installment** → cash-paid installments collected twice → pull before sending.

## Related

`domains/real-estate/payment-plans.md` · `domains/accounting/cheques-post-dated.md` · `domains/real-estate/contracts.md` · `domains/real-estate/reservations-deposits.md` · `domains/accounting/bank-reconciliation.md` · `backend/data/working-days-holidays-calendar.md`