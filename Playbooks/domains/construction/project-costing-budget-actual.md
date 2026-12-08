# Project costing: budget vs actual

- **Situation:** construction project cost control (التكاليف الفعلية مقابل الموازنة): cost budget per cost code and cost type (materials, labour, subcontract, equipment, overhead), commitments from purchase orders and subcontracts, actual cost from posted entries, estimate to complete, forecast at completion, margin, percentage of completion and over/under billing; "المشروع ده كسبان ولا خسران", "الموازنة خلصت والشغل لسه".
- **Skip when:** the company only needs P&L per project from posted entries with no budget, commitments or forecast: a project cost centre is enough (`domains/accounting/cost-centres.md`). Company-wide account budgets are `domains/accounting/budgets.md`.
- **Decision:** every project cost is a posted ledger line tagged with `ProjectId` and `CostCode`, rolled into a per-project summary in the posting transaction; the cost budget is a versioned, immutable-once-approved set of lines per cost code; commitments are rows created by approved purchase orders, subcontracts and hire agreements and relieved by relative updates as bills and certificates post; the forecast at completion is actual + open commitment + the manager's estimate to complete, snapshotted monthly. Cost codes, cost types, the overrun policy and the revenue method the owner or the accountant states win over these defaults; actuals only from the ledger, integer money and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Cost per project and cost code from posted entries, one budget per project |
| Standard | Budget versions, commitments, forecast at completion, monthly cost report |
| Advanced | Percentage-of-completion revenue, over/under billing, overhead allocation, budget control on purchase orders |

## Rules

### Minimum — always, never cut

- Journal lines on project-related accounts carry `ProjectId` and `CostCode` dimensions; each account's policy says `Required`, `Optional` or `None`, enforced in the posting function: missing on `Required` → `422 COST_CODE_REQUIRED` (`domains/accounting/cost-centres.md`).
- `ProjectCostBalances (TenantId, ProjectId, CostCode, CostType, PeriodId, ActualMinor)` unique `(TenantId, ProjectId, CostCode, CostType, PeriodId)`, is upserted in the posting transaction with `INSERT … ON CONFLICT (…) DO UPDATE SET "ActualMinor" = "ProjectCostBalances"."ActualMinor" + EXCLUDED."ActualMinor"` (a reversal adds a negative amount; never read-then-write); reports read it, never documents.
- `ProjectCostBudgets (TenantId, ProjectId, VersionNo, Status, SourceVariationId, Reason)` and `ProjectCostBudgetLines (BudgetId, CostCode, CostType, MaterialId, QtyBase, AmountMinor)`; `Status` `Draft → Approved → Superseded`; an approved version is immutable (`409 BUDGET_LOCKED`), a revision supersedes it in one transaction.
- Cost codes follow the BOQ's `CostCode` mapping so budget, actual and certified revenue meet on one key (`domains/construction/projects-boq.md`).
- Every query filters `TenantId`, and project managers see only their projects (`backend/auth/scoped-access.md`).

### Standard — adds

- `ProjectCommitments (TenantId, ProjectId, CostCode, SourceType, SourceId, CommittedMinor, RelievedMinor)`, unique `(TenantId, SourceType, SourceId, CostCode)`; created when a PO, subcontract or hire agreement is approved; relieved with `SET "RelievedMinor" = "RelievedMinor" + $1 WHERE "RelievedMinor" + $1 <= "CommittedMinor"` as bills and certificates post. A bill above its commitment relieves the rest and the excess is plain actual.
- Open commitment = committed − relieved; it is never added to actual and never posted to the ledger.
- Monthly forecast: the project manager enters estimate to complete (ETC) per cost code; `ForecastAtCompletion = Actual + OpenCommitment + ETC`, and `Variance = Budget − Forecast`; each month's figures are frozen in a snapshot for the cost report (`backend/reporting/report-snapshots.md`).
- Budget revisions from approved variations reference the variation; revisions without one need a reason and the approver role (`backend/workflows/approvals.md`).
- Budget control on purchase orders reuses the conditional commit of `domains/accounting/budgets.md` per project and cost code: hard mode → `409 BUDGET_EXCEEDED`, soft mode records the overrun with a reason.
- Owned equipment and site overhead reach projects only by posted allocation entries (`domains/construction/equipment-hours.md`).

### Advanced — adds

- Percentage of completion (cost-to-cost): `Earned = ContractRevenue × Actual ÷ ForecastCost`, integer math, rounded once; over-billing (certified > earned) is a contract liability and under-billing a contract asset, posted by a month-end entry that reverses next month. Whether and how to apply it (and the accounting standard behind it) is the accountant's decision.
- A forecast cost above contract revenue flags an expected loss for the accountant at once; it is not spread over the remaining months by the code.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Revenue 100,000,000.00, actual 30,000,000.00, forecast cost 84,000,000.00 | Completion 35.71%; earned 35,714,285.71; certified 40,000,000.00 gives over-billing 4,285,714.29 |
| Supplier bill of 120,000.00 against a PO commitment of 100,000.00 | Commitment fully relieved; actual +120,000.00; 20,000.00 shows as price variance |
| PO for 1,000,000.00 where budget − actual − open commitment is 600,000.00 | Hard mode `409 BUDGET_EXCEEDED`; soft mode approves with a recorded reason |
| Cement bill posted with no cost code on a `Required` account | `422 COST_CODE_REQUIRED` naming the line |
| Posted entry reversed in the next month | The reversal's negative amounts land in the reversal's period; the original month's snapshot is unchanged |
| Budget revised on the 20th | The cost report as of the 15th uses the earlier version; as of month end, the new one |
| Forecast cost 110,000,000.00 on a 100,000,000.00 contract | Expected loss of 10,000,000.00 flagged to the accountant immediately |
| ETC entered as negative or above 10^15 | `400 VALIDATION_FAILED` |
| Manager of project A asks for project B's report | `404 PROJECT_NOT_FOUND` |
| Data at 100×: 10 million project ledger lines, 300 projects | Reports read `ProjectCostBalances` by `(TenantId, ProjectId, PeriodId)` and commitments by `(TenantId, ProjectId)`; raw lines only for drill-down, paged |
| Twice / parallel: two bills relieve the same commitment at once | The guarded relative update keeps relieved ≤ committed; the second relieves only what is left, the excess is actual |
| Twice / parallel: the monthly snapshot job runs twice | Unique `(TenantId, ProjectId, PeriodId)` on snapshots: one snapshot |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function Earned(ContractRevenueMinor: bigint, ActualMinor: bigint, ForecastCostMinor: bigint) {
  if (ForecastCostMinor <= 0n) return 0n
  const Capped = ActualMinor > ForecastCostMinor ? ForecastCostMinor : ActualMinor
  return (ContractRevenueMinor * Capped * 2n + ForecastCostMinor) / (ForecastCostMinor * 2n)
}

export async function RelieveCommitment(Tx: TTx, TenantId: string, Source: { Type: string; Id: string; CostCode: string }, AmountMinor: bigint) {
  const [Open] = await Tx.select({ Committed: ProjectCommitments.CommittedMinor, Relieved: ProjectCommitments.RelievedMinor })
    .from(ProjectCommitments)
    .where(and(eq(ProjectCommitments.TenantId, TenantId), eq(ProjectCommitments.SourceType, Source.Type), eq(ProjectCommitments.SourceId, Source.Id), eq(ProjectCommitments.CostCode, Source.CostCode)))
    .for("update")
  if (!Open) return 0n
  const Left = Open.Committed - Open.Relieved
  const Relief = AmountMinor < Left ? AmountMinor : Left
  if (Relief > 0n) {
    await Tx.update(ProjectCommitments).set({ RelievedMinor: sql`${ProjectCommitments.RelievedMinor} + ${Relief}` })
      .where(and(eq(ProjectCommitments.TenantId, TenantId), eq(ProjectCommitments.SourceType, Source.Type), eq(ProjectCommitments.SourceId, Source.Id), eq(ProjectCommitments.CostCode, Source.CostCode),
        sql`${ProjectCommitments.RelievedMinor} + ${Relief} <= ${ProjectCommitments.CommittedMinor}`))
  }
  return Relief
}
```

`RelieveCommitment` runs inside the bill's or certificate's posting transaction; the row lock makes the read that decides the relief safe, and the returned relief lets the caller report the price variance. `Earned` rounds half-up once on the final figure.

## Verify

- [ ] `[M]` Sum of `ProjectCostBalances` per project equals the sum of its posted lines.
- [ ] `[S]` Committed − relieved never goes negative after 50 parallel bill postings.
- [ ] `[S]` A cost report snapshot does not change after a later reversal or budget revision.
- [ ] `[A]` 30/84 of 100,000,000.00 earns exactly 35,714,285.71.

## Pitfalls

- **Actual cost taken from POs or certificates before posting** → report disagrees with the books → ledger only.
- **Commitments added into actual** → costs counted twice when the bill arrives → separate open commitment.
- **Editing the approved budget** → variance history lost → versions.

## Related

`domains/accounting/budgets.md` · `domains/accounting/cost-centres.md` · `domains/accounting/general-ledger.md` · `domains/construction/projects-boq.md` · `domains/construction/variation-orders.md` · `domains/construction/equipment-hours.md` · `backend/reporting/report-snapshots.md`