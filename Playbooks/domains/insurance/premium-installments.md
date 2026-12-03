# Premium installments

- **Situation:** paying an insurance premium in monthly or quarterly installments (تقسيط القسط), taxes and fees on the first installment, a client who stops paying, grace period, cancellation for non-payment, earned vs unearned premium, a claim while installments are still unpaid, a total loss on an installment policy.
- **Skip when:** premiums are always paid in full before issue; the business lends the money itself to a consumer as a loan (that is `domains/fintech/installments.md`, and possibly a licensed consumer-finance activity: confirm with the owner's lawyer).
- **Decision:** the premium schedule is generated once at issue as `PremiumInstallments` rows that sum exactly to the version's gross premium, each split into `ChargesMinor` (taxes and fees, all on installment 1 by default) and `NetMinor`; payments allocate oldest first exactly like `domains/fintech/installments.md`; an installment still unpaid after its grace and the notice period cancels the policy by a cancellation version effective at the end of grace, and the settlement compares what was paid with the premium earned up to that date. Grace days, notice days, the cancellation date rule and where charges sit are the wording's and the owner's (confirm with the lawyer); exact sums, guarded transitions and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few installment policies, staff record payments, cancellation by hand |
| Standard | Grace and notice rules run by jobs, claim offsets, endorsements changing the schedule |
| Advanced | Auto-charge by saved card or direct debit, tens of thousands of schedules, collections agency handover |

## Rules

### Minimum — always, never cut

- `PremiumInstallments(TenantId, PolicyId, PolicyVersionId, Number, DueDate date, NetMinor, ChargesMinor, AmountMinor, PaidMinor, GraceDays, Status ('Open','Paid','Void'), NoticeSentAt, CancelNotBefore)`, unique `(TenantId, PolicyId, Number)`, `CHECK ("AmountMinor" = "NetMinor" + "ChargesMinor" AND "PaidMinor" BETWEEN 0 AND "AmountMinor")`.
- Schedule: net split by integer division with the remainder on the last installment (`backend/data/money.md`), charges on installment 1 (the owner may name another rule), sum equal to gross; due dates anchored to the first due day and clamped to the month's end.
- Cover is bound only when installment 1 is captured, unless the owner's binding rule says otherwise (`domains/insurance/policies-quotes.md`).
- Payments allocate oldest due first under the policy row lock (taken first, as the cancellation job does), then the installments locked `ORDER BY "DueDate", "Number"`; only `Open` installments receive money; one allocation row per `(PaymentId, InstallmentId)`; within an installment charges are covered before net (taxes are owed whatever happens). The amount comes from the captured payment row, never the request body.
- A payment for a cancelled policy is not allocated: it stays unallocated and is refunded or used for a reinstatement the underwriter approves.
- `GraceDays` is copied from the product onto each installment at issue; changing the product later never shortens grace on live policies.
- Every query filters `TenantId`; a client sees only his own policies; another client's or tenant's policy id → `404`.

### Standard — adds

- Notice job: an installment past `DueDate + GraceDays` (Cairo date) that is still unpaid gets one notice (`domains/messaging/notifications.md`), `NoticeSentAt` and `CancelNotBefore = NoticeSentAt + NoticeDays` set in one guarded update `WHERE "NoticeSentAt" IS NULL`. `NoticeDays` is copied from the product at issue like `GraceDays`; its legal minimum is a dated settings row the owner's lawyer confirms.
- Cancellation job: after `CancelNotBefore`, lock the policy, re-check the installment under lock, issue a `Cancellation` version effective at `DueDate + GraceDays` (`domains/insurance/renewals-endorsements.md`), and set remaining `Open` installments to `Void` in the same transaction.
- Settlement after cancellation: `EarnedNet = AnnualNet − ProRataMinor(AnnualNet, RemainingDays, TermDays)`; `ChargesKept` = non-refundable charges in full plus refundable charges minus their pro-rata refund; `Balance = Paid − EarnedNet − ChargesKept`; positive → refund through `domains/billing/refunds.md`, negative → a `PremiumDebts` row the owner collects or writes off. Never silently zero.
- Cover runs during grace: a loss in grace is covered, and the unpaid due amount is deducted from the claim payment.
- Claim offset: a partial-loss payment first settles installments already due; a total loss makes every remaining installment due and deducts them all. The offset is an allocation with `Source = 'ClaimOffset'` and the claim payment id (`domains/insurance/claims-workflow.md`).
- Endorsement movements follow one owner rule: positive billed as an extra installment due now, or spread over unpaid ones; negative reduces unpaid installments from the last, then refunds.
- Commission is earned on collected net, not on billed premium (`domains/insurance/broker-commissions.md`).

### Advanced — adds

- Auto-charge with saved cards, idempotent per `(InstallmentId, Attempt)` (`domains/payments-egypt/saved-cards-tokenization.md`), retries before the grace ends.
- Debts older than the owner's limit move to an external collector by export, keeping the ledger rows.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Net 10,000.00 + charges 2,350.75 in 4 installments | 4,850.75, then 2,500.00 three times; sum 12,350.75 |
| Net 10,000.01 in 3 installments, no charges | 3,333.33, 3,333.33, 3,333.35 |
| First due 31 January, monthly | 28/29 Feb, 31 Mar, 30 Apr: anchored on the 31st |
| Client pays at 10:00 on the day after grace ended; cancellation job not yet run | The job re-checks under lock, finds it paid, does nothing |
| Cancellation ran at 00:05, the client pays at 10:00 | Payment stays unallocated; refund or approved reinstatement (new version with a no-loss declaration) |
| Loss on day 10 of a 30-day grace, installment 2 unpaid | Covered; claim payment reduced by installment 2's unpaid amount |
| Total loss with installments 5–12 unpaid | All eight deducted from the claim payment; the policy ends; no premium refund |
| Cancellation for non-payment: paid 4,850.75 (charges 2,350.75, all non-refundable, + net 2,500.00), earned net 5,200.00 | Balance `4,850.75 − 5,200.00 − 2,350.75 = −2,700.00`: a `PremiumDebts` row of 2,700.00; never dropped |
| Client opens another client's schedule by id | `404 POLICY_NOT_FOUND` |
| Data at 100×: 2M open installments, nightly jobs | Partial indexes `(DueDate) WHERE "Status" = 'Open' AND "PaidMinor" < "AmountMinor"` for notices and `(CancelNotBefore) WHERE "Status" = 'Open' AND "NoticeSentAt" IS NOT NULL` for cancellations; keyset chunks of 1,000; one short transaction per policy |
| Twice / parallel: the cancellation job runs twice, or a payment lands while it runs | Policy row lock; the guarded `Active → Cancelled` matches once; a payment committed first stops the cancellation, one committed after is unallocated |
| Twice / parallel: payment webhook and a cashier entry for the same installment | Both lock the policy row, then its installments `ORDER BY "DueDate", "Number"`; allocations never exceed `AmountMinor`; the replayed webhook finds its allocation rows and returns |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function AddMonthsClamped(First: string, Months: number) {
  const [Y, M, D] = First.split("-").map(Number)
  const Last = new Date(Date.UTC(Y, M - 1 + Months + 1, 0)).getUTCDate()
  return new Date(Date.UTC(Y, M - 1 + Months, Math.min(D, Last))).toISOString().slice(0, 10)
}

export function BuildPremiumSchedule(NetMinor: bigint, ChargesMinor: bigint, Count: number, FirstDue: string) {
  if (!Number.isInteger(Count) || Count < 1 || Count > 12 || NetMinor <= 0n || ChargesMinor < 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Count", Code: "out_of_range", Params: { Max: 12 } }])
  const Base = NetMinor / BigInt(Count)
  const Rest = NetMinor - Base * BigInt(Count)
  return Array.from({ length: Count }, (_, I) => {
    const Net = I === Count - 1 ? Base + Rest : Base
    const Charges = I === 0 ? ChargesMinor : 0n
    return { Number: I + 1, DueDate: AddMonthsClamped(FirstDue, I), NetMinor: Net, ChargesMinor: Charges, AmountMinor: Net + Charges }
  })
}

export async function CancelForNonPayment(TenantId: string, PolicyId: string, InstallmentId: string) {
  return Db.transaction(async (Tx) => {
    const [P] = await Tx.select({ Status: Policies.Status }).from(Policies).where(and(eq(Policies.TenantId, TenantId), eq(Policies.Id, PolicyId))).for("update")
    if (!P || P.Status !== "Active") return { Cancelled: false }
    const [Due] = await Tx.select({ CancelFrom: sql<string>`("DueDate" + "GraceDays")::text` }).from(PremiumInstallments)
      .where(and(eq(PremiumInstallments.TenantId, TenantId), eq(PremiumInstallments.PolicyId, PolicyId), eq(PremiumInstallments.Id, InstallmentId),
        eq(PremiumInstallments.Status, "Open"), lt(PremiumInstallments.PaidMinor, PremiumInstallments.AmountMinor), lte(PremiumInstallments.CancelNotBefore, sql`now()`)))
      .for("update")
    if (!Due) return { Cancelled: false }
    await CancelPolicy(Tx, { TenantId, PolicyId, EffectiveDate: Due.CancelFrom, Initiator: "Insurer", Reason: "NonPayment" })
    await Tx.update(PremiumInstallments).set({ Status: "Void" })
      .where(and(eq(PremiumInstallments.TenantId, TenantId), eq(PremiumInstallments.PolicyId, PolicyId), eq(PremiumInstallments.Status, "Open")))
    return { Cancelled: true }
  })
}
```

`CancelPolicy` issues the `Cancellation` version with the guarded `Active → Cancelled` update, computes the settlement with `ProRataMinor` from `domains/insurance/renewals-endorsements.md`, and enqueues the refund or debt notice through the Outbox. The job feeds `CancelForNonPayment` from the partial index, one policy per transaction.

Other stacks: the same allocation loop as `domains/fintech/installments.md`; the cancellation must re-check payment under the same lock the payment takes.

## Verify

- [ ] `[M]` Schedules for 1, 3, 4 and 12 installments of awkward amounts sum exactly to the gross premium.
- [ ] `[M]` A payment for a cancelled policy creates no allocation.
- [ ] `[S]` A payment committed before the cancellation job's lock prevents the cancellation.
- [ ] `[S]` A total-loss claim deducts every unpaid installment exactly once.
- [ ] `[S]` The settlement after a non-payment cancellation equals paid minus earned, as a refund or a debt row.
- [ ] `[A]` Auto-charge retried after a timeout charges once.

## Pitfalls

- **Cancelling from the due date with no grace or notice** → claims refused that the wording covers → grace and notice from the snapshot, confirmed with the lawyer.
- **Charges spread across installments, then a cancellation** → tax refunded or lost → charges on installment 1, covered first.
- **Paying a claim without deducting unpaid premium** → the insurer pays for cover it never received → claim offset rows.
- **Status `Overdue` typed by staff** → drifts from payments → derived from dates and `PaidMinor` by the job.

## Related

`domains/fintech/installments.md` · `domains/insurance/renewals-endorsements.md` · `domains/insurance/claims-workflow.md` · `domains/insurance/broker-commissions.md` · `domains/billing/dunning.md` · `backend/workflows/scheduled-jobs.md`
