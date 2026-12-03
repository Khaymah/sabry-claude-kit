# Insurance claims workflow (insurer or TPA side)

- **Situation:** first notice of loss (بلاغ الحادث / اخطار المطالبة), registering a claim against a policy, "is he covered on that date?", reserves (الاحتياطي), partial and final payments, adjuster and manager payment limits, rejected and reopened claims, recoveries from the other party, salvage, suspicious claims sent to investigation.
- **Skip when:** the app is a clinic or workshop billing an insurer (`domains/healthcare/insurance-claims.md`, `domains/automotive/insurance-repair-claims.md`); the insurer's core system owns claims and we only show a status.
- **Decision:** a claim is checked against the policy version in force at the loss instant and moves through one guarded state machine (`Notified → Registered → UnderAssessment → Approved | PartiallyApproved | Rejected → Settled → Closed`, plus `Reopened`); money is tracked only as append-only `ClaimReserveMovements` with cached `OutstandingMinor` and `PaidMinor` on the claim changed in the same transaction, so outstanding plus paid always equals incurred; every payment is executed once from an approval whose authority covers the claim's cumulative paid amount, and fraud signals hold payments for investigation but never auto-reject. Status names, codes and thresholds are defaults when the project has none; the reserve ledger, the version-at-loss rule, approval authority and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Few claims, one adjuster, payments approved by one manager |
| Standard | Claims staff with authority levels, reserves reviewed, fraud flags, recoveries, SLA timers |
| Advanced | Thousands of claims a month, TPA or reinsurer reporting, automated triage |

## Rules

### Minimum — always, never cut

- Every notification is registered, even when not covered; a claim outside cover is `Rejected` with a reason code (`LOSS_BEFORE_INCEPTION`, `POLICY_CANCELLED`, `PERIL_EXCLUDED`), never refused at the door.
- Coverage uses the highest `VersionNo` with `EffectiveAt <= LossAt`, then requires `LossAt < ExpiryAt` of that version (`domains/insurance/renewals-endorsements.md`); the claim stores `PolicyVersionId`, and the deductible, limits and wording come from that version.
- `LossAt` is validated at the edge: not in the future, not more than the wording's notification limit in the past without a `LateNotice` flag; `NotifiedAt` is server time.
- `ClaimReserveMovements(TenantId, ClaimId, Kind ('Initial','Adjustment','Payment','Recovery','Close','Reopen'), ReserveDeltaMinor, PaidDeltaMinor, ClaimPaymentId, Reason, CreatedBy, CreatedAt)`, never updated or deleted; the claim's cached columns change by relative updates in the same transaction; `CHECK ("OutstandingMinor" >= 0)`.
- A payment moves money from outstanding to paid (`ReserveDelta = −Amount`, `PaidDelta = +Amount`); a payment above the outstanding reserve → `409 RESERVE_INSUFFICIENT`: the reserve is raised first, within the adjuster's reserve authority.
- Payments run from `backend/workflows/approvals.md`: authority is checked against the claim's paid total after this payment, so three payments of 40,000 cannot slip under a 50,000 limit; the requester never approves.
- The payee and bank account come from verified records (policyholder, approved workshop or provider); an account changed in the last 48 hours (owner's value) holds the payment until a second user verifies it.
- Every query filters `TenantId`; claimants and workshops see only their own claims; another tenant's or claimant's claim id → `404`; documents through short-lived signed URLs (`backend/files/signed-urls-storage.md`).

### Standard — adds

- Fraud signals as rows `ClaimFlags(ClaimId, Code, Score, CreatedAt)`: loss within 30 days of inception or of a sum-insured increase, late notice, loss days before expiry or after a missed installment, more than two claims in 12 months, the same phone, national ID or bank account on unrelated claimants, the same workshop or provider recurring with one adjuster. Thresholds are the owner's. A total score at or above the threshold sets `UnderInvestigation`; payments then → `409 CLAIM_UNDER_INVESTIGATION`. The claimant is not told why.
- Transitions follow `backend/workflows/state-machines.md` with preconditions: `Approved` needs every required document for the peril; `Closed` writes a `Close` movement bringing outstanding to zero; `Reopened` writes a `Reopen` movement with a reason.
- Recoveries (from the at-fault party's insurer) and salvage sales are `Recovery` movements with negative `PaidDelta`; net incurred falls, payments already made stay.
- Unpaid premium is deducted from the payment (`domains/insurance/premium-installments.md`); the deduction is its own line on the payment voucher.
- SLA timers per status (`StatusChangedAt`), escalation by `backend/workflows/scheduled-jobs.md`.

### Advanced — adds

- Monthly bordereaux to reinsurers or the TPA from movements by `CreatedAt`, never from cached columns.
- Triage scoring routes simple claims to fast-track; the score and model version are stored on the claim.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Loss at 23:30 Cairo on the last day of cover (`ExpiryAt` is 00:00 next day) | Covered |
| Loss three days before inception | Registered, then `Rejected` with `LOSS_BEFORE_INCEPTION` |
| Loss after a cancellation version took effect | Latest version is the cancellation with `ExpiryAt` before the loss: `Rejected` `POLICY_CANCELLED` |
| Payment 60,000.00 with 50,000.00 outstanding | `409 RESERVE_INSUFFICIENT`; nothing paid |
| Adjuster with a 50,000.00 limit approves a third payment bringing the paid total to 70,000.00 | Needs the next authority level; the adjuster's approval alone does not execute it |
| Claim 12 days after inception, sum insured raised a week earlier | Flags written, `UnderInvestigation`; payment → `409 CLAIM_UNDER_INVESTIGATION`; the claim stays open |
| Bank account changed one hour before a payment | Payment held until a second user verifies the change |
| Claimant portal requests a claim id of another claimant or tenant | `404 CLAIM_NOT_FOUND` |
| Old claims migrated with only totals | One `Initial` movement for the outstanding and one `Payment` movement for the paid total; cached columns equal the sums |
| Data at 100×: 5M movements, 200,000 open claims | Cached columns serve screens; the open-claims list uses a partial index `(TenantId, Status, StatusChangedAt) WHERE "Status" NOT IN ('Closed','Rejected')`; bordereaux read movements by `(TenantId, CreatedAt)` in keyset chunks |
| Twice / parallel: two staff execute payments on the same claim at once | The claim row lock serialises them; the second sees the reduced outstanding and fails `RESERVE_INSUFFICIENT` if it no longer fits |
| Twice / parallel: the payment job retries after a timeout | Guarded `Approved → Executed` on the payment: the retry matches no row, finds it `Executed` and returns `Replayed`; unique `(TenantId, ClaimPaymentId, Kind)` on movements; one movement, one transfer |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function VersionAtLoss(Tx: TTx, TenantId: string, PolicyId: string, LossAt: Date) {
  const [V] = await Tx.select().from(PolicyVersions)
    .where(and(eq(PolicyVersions.TenantId, TenantId), eq(PolicyVersions.PolicyId, PolicyId), lte(PolicyVersions.EffectiveAt, LossAt)))
    .orderBy(desc(PolicyVersions.VersionNo)).limit(1)
  return V && LossAt < V.ExpiryAt ? V : null
}

export async function ExecuteClaimPayment(TenantId: string, ClaimPaymentId: string) {
  return Db.transaction(async (Tx) => {
    const [Pay] = await Tx.update(ClaimPayments).set({ Status: "Executed" })
      .where(and(eq(ClaimPayments.TenantId, TenantId), eq(ClaimPayments.Id, ClaimPaymentId), eq(ClaimPayments.Status, "Approved")))
      .returning({ ClaimId: ClaimPayments.ClaimId, AmountMinor: ClaimPayments.AmountMinor })
    if (!Pay) {
      const [Prior] = await Tx.select({ Status: ClaimPayments.Status }).from(ClaimPayments).where(and(eq(ClaimPayments.TenantId, TenantId), eq(ClaimPayments.Id, ClaimPaymentId)))
      if (!Prior) throw new AppError("CLAIM_PAYMENT_NOT_FOUND", 404)
      if (Prior.Status === "Executed") return { Replayed: true }
      throw new AppError("INVALID_TRANSITION", 409, { Current: Prior.Status, Requested: "Executed" })
    }
    const [Claim] = await Tx.select({ UnderInvestigation: Claims.UnderInvestigation }).from(Claims)
      .where(and(eq(Claims.TenantId, TenantId), eq(Claims.Id, Pay.ClaimId))).for("update")
    if (!Claim) throw new AppError("CLAIM_NOT_FOUND", 404)
    if (Claim.UnderInvestigation) throw new AppError("CLAIM_UNDER_INVESTIGATION", 409)
    const Updated = await Tx.update(Claims)
      .set({ OutstandingMinor: sql`${Claims.OutstandingMinor} - ${Pay.AmountMinor}`, PaidMinor: sql`${Claims.PaidMinor} + ${Pay.AmountMinor}` })
      .where(and(eq(Claims.TenantId, TenantId), eq(Claims.Id, Pay.ClaimId), gte(Claims.OutstandingMinor, Pay.AmountMinor),
        inArray(Claims.Status, ["Approved", "PartiallyApproved"])))
      .returning({ Id: Claims.Id })
    if (!Updated.length) throw new AppError("RESERVE_INSUFFICIENT", 409)
    await Tx.insert(ClaimReserveMovements).values({ TenantId, ClaimId: Pay.ClaimId, Kind: "Payment", ReserveDeltaMinor: -Pay.AmountMinor, PaidDeltaMinor: Pay.AmountMinor, ClaimPaymentId, Reason: "Payment" })
    await Enqueue(Tx, TenantId, "SendClaimTransfer", { ClaimPaymentId })
    return { Replayed: false }
  })
}
```

The bank transfer is sent by the job after commit with `ClaimPaymentId` as the idempotency key (`backend/reliability/idempotency.md`); a failed transfer writes a reversing movement, never an edit. Approval of the `ClaimPayments` row (with the cumulative authority check) happens before, in `backend/workflows/approvals.md`. `ClaimReserveMovements` has a unique index on `(TenantId, ClaimPaymentId, Kind) WHERE "ClaimPaymentId" IS NOT NULL`, so a reversal can still reference the payment. Any error after the guarded update (investigation hold, reserve short) rolls the `Executed` status back with it.

Other stacks: claims suites (Guidewire-style) keep the same reserve and payment split; never a single "amount" column overwritten.

## Verify

- [ ] `[M]` For every claim, `OutstandingMinor` and `PaidMinor` equal the sums of its movements.
- [ ] `[M]` A loss after a cancellation's effective instant is not covered; a loss at 23:30 on the last day is.
- [ ] `[M]` Executing an approved payment twice creates one movement.
- [ ] `[S]` Cumulative payments over an adjuster's limit require the next level.
- [ ] `[S]` A claim flagged for investigation cannot be paid until cleared.
- [ ] `[A]` A bordereau rebuilt from movements matches the month's cached deltas.

## Pitfalls

- **Coverage checked against today's version** → endorsements after the loss decide the claim → version at loss.
- **Single `ClaimAmount` column edited as estimates change** → no reserve history for regulators or reinsurers → movements.
- **Authority checked per payment, not cumulative** → large claims paid in small slices → cumulative check.
- **Auto-rejecting flagged claims** → honest customers refused and regulator complaints → investigation hold with a human decision.

## Related

`domains/insurance/motor-claims-surveys.md` · `domains/insurance/medical-network-approvals.md` · `domains/insurance/premium-installments.md` · `backend/workflows/state-machines.md` · `backend/workflows/approvals.md` · `domains/fintech/fraud-velocity-rules.md` · `backend/data/audit-log.md`
