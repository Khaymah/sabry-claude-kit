# Subcontractor progress claims

- **Situation:** certifying subcontractors' work (مستخلصات مقاولي الباطن): measured quantities per BOQ item each period, previous vs current vs cumulative, retention (تامين الاعمال / المحتجز), advance recovery (استرداد الدفعة المقدمة), back-charges for materials we supplied, statutory deductions, net payable; "المستخلص اتصرف مرتين", "الكميات اتكررت في مستخلصين".
- **Skip when:** the subcontract is a fixed fee paid on milestones with no quantities, retention or advance: a supplier bill per milestone is enough (`domains/accounting/accounts-payable.md`). The client-facing side (claims we submit and the engineer certifies) is `domains/construction/progress-invoices-certificates.md`.
- **Decision:** every certificate stores **cumulative** quantities and amounts per BOQ item and cumulative deductions; this period's figures are always cumulative minus the previous approved certificate's cumulative, so rounding never drifts and a correction is simply a lower cumulative; certificates of one subcontract are numbered and approved strictly in order, an approved certificate is immutable, and it posts once to payables. Deduction kinds, rates, the order of approval steps and codes the owner or the project already uses win over these defaults; integer money, the tenant filter, the in-order chain and immutability are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few subcontractors, certificates prepared by the QS and paid by accounts |
| Standard | Many subcontracts, retention, advances, back-charges, portal submissions, approval chain |
| Advanced | Hundreds of certificates a month, materials on site, price escalation, back-to-back with the client's certificates |

## Rules

### Minimum — always, never cut

- `ProgressClaims (TenantId, WorkContractId, Number, PeriodEnd date, Status, BoqVersionId, GrossCumMinor, DeductionsCumMinor, NetCumMinor, NetThisMinor, Version)`, unique `(TenantId, WorkContractId, Number)`; `WorkContracts.Direction = 'Payable'` (`domains/construction/projects-boq.md`).
- `ClaimLines (TenantId, ClaimId, ItemKey, CumQtyMilli, RateMinor, CumAmountMinor, PrevCumAmountMinor)`, unique `(TenantId, ClaimId, ItemKey)`; `CumAmountMinor = (CumQtyMilli × RateMinor + 500) ÷ 1000` from the cumulative quantity, never a sum of rounded period amounts.
- Status: `Draft → Submitted → Approved → Posted`, plus `Returned` (back to `Draft` with the reviewer's note). Each move is a guarded `UPDATE … WHERE "Status" = <expected>`; an edit of an `Approved` or `Posted` certificate is `409 CLAIM_LOCKED`.
- One open certificate per subcontract: partial unique index on `(TenantId, WorkContractId) WHERE "Status" IN ('Draft','Submitted','Returned')`; a second → `409 CLAIM_OPEN_EXISTS`. Certificate N is created only after N−1 is `Approved` or `Posted`, and its previous cumulative values are copied from N−1 in the creating transaction.
- Cumulative quantity per item is checked against the current BOQ version and the overrun tolerance: beyond it → `409 BOQ_QTY_EXCEEDED` (`domains/construction/projects-boq.md`).
- Amounts are `bigint` piasters, quantities milli-units, item rates piasters per unit, percentages (retention, recovery, statutory) basis points (`backend/data/money.md`); every read and write filters `TenantId`, and a subcontractor portal user reads only certificates of his own subcontracts.

### Standard — adds

- `ClaimDeductions (TenantId, ClaimId, Kind, CumMinor, ThisMinor, RateBps, RateRowId, SourceType, SourceId, Reason)`; `Kind` in `Retention`, `AdvanceRecovery`, `BackCharge`, `Penalty`, `Statutory`. This period = cumulative − previous cumulative for every cumulative kind.
- Retention cumulative = `GrossCum × RetentionBps` half-up, capped at the contract's `RetentionCapMinor`; release is a separate document (`domains/construction/retention-bonds.md`).
- Advance recovery cumulative = `max(0, GrossCum − AdvanceRecoveryStartMinor) × AdvanceRecoveryBps`, capped at the advance paid; the final certificate recovers whatever remains. Each period's recovery posts as an application of the supplier advance (`domains/accounting/supplier-advances.md`).
- Back-charges (materials issued to the subcontractor, site services, damage) reference their source row; unique `(TenantId, SourceType, SourceId)` on deductions, so one material issue is charged once (`domains/construction/site-material-requests.md`).
- Statutory deductions (contracting social-insurance share, stamp tax where it applies) are computed on this period's gross from dated `StatutoryRates (Kind, ValidFrom, ValidTo, RateBps)` rows in force on `PeriodEnd`; the row id is stored. Rates and whether each applies are confirmed with the owner's accountant, never defaults in code. Withholding tax is taken at payment (`domains/accounting/withholding-tax-egypt.md`).
- Posting the approved certificate is one entry through `PostDocument` keyed `('ProgressClaim', ClaimId, 'Certify')`: debit project cost (this period's gross, by cost code), credit Payables (net), `RetentionPayable`, `SupplierAdvances`, and the back-charge accounts (`domains/accounting/general-ledger.md`). The payable is released for payment only when the subcontractor's tax invoice for this certificate is recorded, if the accountant requires it.
- Approval follows `backend/workflows/approvals.md`: site engineer confirms quantities, QS prices and deducts, project manager approves; the submitter never approves (`403 SELF_APPROVAL_FORBIDDEN`). Measurement sheets and photos attach to the certificate (`backend/data/attachments-model.md`).

### Advanced — adds

- Materials on site: a separate cumulative line at the contract's percentage of invoiced value, reversed when the materials are built in.
- Back-to-back: a subcontract item linked to the client's BOQ item shows the quantity certified to us beside the quantity we certify to the subcontractor.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Item at 850.00/م3, previous cumulative 400 م3, now 640 م3 | Cumulative 544,000.00, previous 340,000.00, this period 204,000.00 |
| Item 0.333 م3 at 10.00 for three periods | Cumulative amounts 3.33, 6.66, 9.99 from cumulative quantities; periods sum exactly to the final |
| Gross cumulative 3,000,000.00, retention 5% capped at 500,000.00, advance 1,000,000.00 recovered at 10% from the first pound (`AdvanceRecoveryStartMinor` 0) | Retention cumulative 150,000.00, recovery cumulative 300,000.00; each period deducts only the increase |
| Gross passes the contract value on a remeasured job | Retention stops at the cap; recovery stops at the advance paid |
| QS lowers an item that was over-measured last period | Line this period is negative with a required reason; a negative net certificate posts as a debit note against the subcontractor, never a negative payment |
| Certificate 4 created while 3 is `Submitted` | `409 CLAIM_OPEN_EXISTS` |
| Edit a quantity on an approved certificate | `409 CLAIM_LOCKED`; corrections go in the next certificate's cumulative |
| The same rebar issue added as a back-charge twice | Unique source key: second insert fails, `409 BACKCHARGE_DUPLICATE` |
| Statutory rate changes mid-month | The row in force on `PeriodEnd` applies; its id is stored, old certificates keep their rate |
| Subcontractor sends another subcontract's claim id, or `CumQtyMilli` of `-1` or 10^13 | `404 CLAIM_NOT_FOUND` through the scoped filter; `400 VALIDATION_FAILED` for the quantity |
| Data at 100×: 300 certificates a month, 5,000 lines each | New certificate lines copied from N−1 by one `INSERT … SELECT`; totals by `SUM` per claim; index `(TenantId, ClaimId)` on lines |
| Twice / parallel: two managers press "approve", or a retried post job | Guarded `UPDATE … WHERE "Status" = 'Submitted'` lets one approve, the other gets `409 CLAIM_LOCKED`; the posting source key yields one entry |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TTerms = { RetentionBps: bigint; RetentionCapMinor: bigint | null; AdvanceMinor: bigint; AdvanceRecoveryBps: bigint; AdvanceRecoveryStartMinor: bigint; IsFinal: boolean }
const Bps = (Amount: bigint, Rate: bigint) => (Amount * Rate + 5_000n) / 10_000n
const Min = (A: bigint, B: bigint) => (A < B ? A : B)

export function CumulativeDeductions(GrossCum: bigint, T: TTerms) {
  const Retention = T.RetentionCapMinor === null ? Bps(GrossCum, T.RetentionBps) : Min(Bps(GrossCum, T.RetentionBps), T.RetentionCapMinor)
  const Base = GrossCum > T.AdvanceRecoveryStartMinor ? GrossCum - T.AdvanceRecoveryStartMinor : 0n
  const Recovery = T.IsFinal ? T.AdvanceMinor : Min(Bps(Base, T.AdvanceRecoveryBps), T.AdvanceMinor)
  return { Retention, Recovery }
}

export function ThisPeriod(Cum: { Gross: bigint; Retention: bigint; Recovery: bigint; Other: bigint }, Prev: typeof Cum) {
  const Gross = Cum.Gross - Prev.Gross
  const Deductions = Cum.Retention - Prev.Retention + (Cum.Recovery - Prev.Recovery) + (Cum.Other - Prev.Other)
  return { Gross, Deductions, Net: Gross - Deductions }
}

export async function ApproveClaim(TenantId: string, ClaimId: string, ApproverId: string) {
  return db.transaction(async (Tx) => {
    const [Claim] = await Tx.update(ProgressClaims).set({ Status: "Approved", ApprovedBy: ApproverId, ApprovedAt: sql`now()`, Version: sql`${ProgressClaims.Version} + 1` })
      .where(and(eq(ProgressClaims.TenantId, TenantId), eq(ProgressClaims.Id, ClaimId), eq(ProgressClaims.Status, "Submitted"), ne(ProgressClaims.SubmittedBy, ApproverId)))
      .returning()
    if (!Claim) {
      const [Found] = await Tx.select({ Status: ProgressClaims.Status, SubmittedBy: ProgressClaims.SubmittedBy }).from(ProgressClaims).where(and(eq(ProgressClaims.TenantId, TenantId), eq(ProgressClaims.Id, ClaimId)))
      if (!Found) throw new AppError("CLAIM_NOT_FOUND", 404)
      throw Found.Status === "Submitted" && Found.SubmittedBy === ApproverId ? new AppError("SELF_APPROVAL_FORBIDDEN", 403) : new AppError("CLAIM_LOCKED", 409)
    }
    await Enqueue(Tx, TenantId, "PostProgressClaim", { ClaimId })
    return Claim
  })
}
```

`CumulativeDeductions` runs when the QS saves the draft; the stored cumulative rows, not a recomputation, are what the next certificate copies as "previous". The posting job calls `PostDocument` with the claim's source key, so a retried job posts once. Other stacks: the same cumulative columns; Excel certificate templates follow the same previous/current/cumulative layout.

## Verify

- [ ] `[M]` Three certificates of 0.333 م3 each sum to the amount of 0.999 م3 exactly.
- [ ] `[M]` Updating a line of an approved certificate fails; a second open certificate is rejected.
- [ ] `[S]` Retention and recovery stop at their caps; the final certificate recovers the whole advance.
- [ ] `[S]` One approval yields one journal entry even when the posting job runs twice.
- [ ] `[A]` Materials-on-site lines reverse when the items are certified as built.

## Pitfalls

- **Storing only this period's quantities** → rounding drifts and a correction needs a negative line nobody understands → cumulative per item.
- **Retention computed on net after recovery** → wrong base and disputes → on gross, as the contract states.
- **Approving out of order** → certificate 5 copies a previous cumulative that later changes → strict chain.

## Related

`domains/construction/projects-boq.md` · `domains/construction/retention-bonds.md` · `domains/construction/progress-invoices-certificates.md` · `domains/accounting/supplier-advances.md` · `domains/accounting/accounts-payable.md` · `domains/accounting/withholding-tax-egypt.md` · `backend/workflows/approvals.md`