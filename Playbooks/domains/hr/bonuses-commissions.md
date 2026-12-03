# Bonuses and sales commissions

- **Situation:** sales commission on collected invoices, target tiers, split commissions between two salespeople, quarterly or yearly bonus, discretionary bonus approved by management, clawback when a sale is refunded, "العموله اتحسبت على فاتوره اترجعت", "الحافز بتاع الربع", a commission plan changed mid-quarter.
- **Skip when:** a fixed monthly allowance with no calculation is a `CompensationItems` row (`domains/hr/salary-structures-grades.md`); commissions paid to outside agents or affiliates, not employees: `domains/fintech/payouts.md`.
- **Decision:** a bonus or commission is an `IncentiveAwards` row (employee, plan version, period, base, rate or tier, amount in minor units, status) calculated by an idempotent job from snapshotted source facts under a versioned `IncentivePlans` rule, approved by someone other than its preparer, and paid only by becoming a `PayrollAdjustments` row with the plan's `PayItemCode` (its taxable and insurable flags decide tax and insurance) in the run of its pay period; a refunded sale produces a negative award in a later period, never an edit of a paid one. The commission base, tier method, caps and forfeiture on leaving are plan rows the owner states; codes and states are defaults when the project has none.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Discretionary bonuses entered and approved by management, paid through payroll |
| Standard | Rule-based commissions on paid invoices, tiers, splits, clawbacks, statements per salesperson |
| Advanced | Several plans per role, team and manager overrides, accelerators, quarterly true-up and caps |

## Rules

### Minimum — always, never cut

- Amounts are integer minor units, rates in basis points (`backend/data/money.md`); one stated rounding rule per award (default half-up to the piaster), applied once.
- Every award references the plan version and the `PayItemCode`; whether it is taxable or insurable comes from `PayItems` (`domains/hr/income-tax-egypt.md`, `domains/hr/social-insurance-egypt.md`), never from the award form.
- Approval is a conditional update `WHERE "Status" = 'Calculated'`, by a user with `Payroll.ApproveIncentives` who is not the preparer and not the beneficiary → else `403 INCENTIVE_SELF_APPROVAL` (default code).
- On approval, the payroll adjustment is created in the same transaction with `SourceType = 'IncentiveAward'`, `SourceId` = the award id, unique `(TenantId, SourceType, SourceId, PayItemCode)`; the award is never paid twice whatever the retries.
- The amount is always computed by the server; an amount in an approve request body is ignored. A manual bonus amount is validated at the edge (positive, ≤ 15 digits, reason ≤ 500 chars).
- Visibility: a salesperson sees their own statement; a manager sees their scope only with `Payroll.ViewIncentives`; tenant and scope filter in every query, UPDATE and DELETE; another employee's award id → `404`.

### Standard — adds

- Source facts are snapshotted into `IncentiveFacts (TenantId, PlanVersionId, EmployeeId, SourceType, SourceId, FactDate, BaseMinor, ShareBps)` with unique `(TenantId, PlanVersionId, SourceType, SourceId, EmployeeId)`, so a re-run never counts an invoice twice.
- Default base: the amount collected in the period net of VAT and of refunds, by the payment's date (`domains/accounting/accounts-receivable.md`); invoiced-not-collected is a plan option the owner must choose explicitly.
- Each fact uses the plan version effective on its `FactDate`, not on the calculation date; a plan change mid-quarter splits the quarter.
- Tiers state their method on the plan: `Marginal` (each slice at its tier rate) or `WholeAmount` (the reached tier's rate on everything); a boundary value belongs to the higher tier only when the plan says `>=`.
- Splits: shares per sale sum to exactly 10,000 bps (`CHECK` on the split set); amounts allocated with the remainder on the named part (default the primary seller) so parts sum to the whole.
- Clawback: a refund or cancelled invoice after the award was paid writes a negative fact in the refund's period; the negative award is recovered within the deduction cap from `LabourRules`, carrying the rest forward (`domains/hr/payroll-loans.md` cap logic).
- The calculation is a job with a singleton key `Incentives:<PlanVersionId>:<Period>` on a `singleton` queue; an award already `Approved` is never recalculated, a difference becomes a new award.
- A leaver's unpaid awards follow the plan's rule (pay in the settlement or forfeit), shown as a line in `domains/hr/end-of-service.md`.

### Advanced — adds

- Manager overrides as their own facts on the team's sales, so a sale can pay the seller and the manager at different rates.
- Quarterly true-up: monthly advances against a quarterly calculation; the true-up award is the difference, possibly negative.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Invoice 100,000 EGP incl. 14% VAT, paid in two parts in March and April | Base net of VAT (87,719.30) split by the payment dates: each month's commission on its collected part |
| Invoice refunded in May after March commission was paid | Negative fact in May; May's award reduced; any shortfall carried within the deduction cap |
| Sales exactly at the tier threshold of 500,000 with `>=` | Higher tier applies; the test pins both sides of the boundary |
| Plan rate changed from 1 February; quarter January–March | January facts use the old version, February–March the new one |
| Sale split 3 ways at 3,334 / 3,333 / 3,333 bps | Shares sum to 10,000; amounts sum exactly to the sale's commission, remainder on the primary |
| Approver is the salesperson's manager and also a split beneficiary of the sale | `403 INCENTIVE_SELF_APPROVAL`; another approver needed |
| Award approved after the period's payroll was locked | Adjustment consumed by the next run; the locked payslip unchanged |
| Salesperson changes the award id in the statement URL to a colleague's | `404` |
| Approve request carrying `"AmountMinor": "99999999"` | Field ignored; the stored calculated amount is paid |
| Data at 100×: 1M paid invoice lines a month, 2,000 salespeople | Facts built by one `INSERT … SELECT … ON CONFLICT DO NOTHING` per plan over the payments index `(TenantId, PaidAt)` for the period; awards from one `GROUP BY EmployeeId`; no per-invoice round trip |
| Twice / parallel: the calculation job runs twice | Unique facts and singleton key: same facts, same awards |
| Twice / parallel: approve clicked twice | Conditional update: one adjustment; the second gets `409 ALREADY_DECIDED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TTier = { FromMinor: bigint; RateBps: bigint }

export function TieredCommission(BaseMinor: bigint, Tiers: TTier[], Method: "Marginal" | "WholeAmount") {
  const Sorted = [...Tiers].sort((A, B) => (A.FromMinor < B.FromMinor ? -1 : 1))
  if (Method === "WholeAmount") {
    const Reached = Sorted.filter((T) => BaseMinor >= T.FromMinor).at(-1)
    return Reached ? (BaseMinor * Reached.RateBps + 5_000n) / 10_000n : 0n
  }
  let Numerator = 0n
  Sorted.forEach((T, I) => {
    const Upper = Sorted[I + 1]?.FromMinor ?? BaseMinor
    const Slice = (BaseMinor < Upper ? BaseMinor : Upper) - T.FromMinor
    if (Slice > 0n) Numerator += Slice * T.RateBps
  })
  return (Numerator + 5_000n) / 10_000n
}

export async function ApproveAward(Ctx: TCtx, AwardId: string) {
  RequirePermission(Ctx, "Payroll.ApproveIncentives")
  return db.transaction(async (Tx) => {
    const [Award] = await Tx.update(IncentiveAwards).set({ Status: "Approved", ApprovedBy: Ctx.UserId })
      .where(and(eq(IncentiveAwards.Id, AwardId), eq(IncentiveAwards.TenantId, Ctx.TenantId), eq(IncentiveAwards.Status, "Calculated"),
        ne(IncentiveAwards.PreparedBy, Ctx.UserId), ne(IncentiveAwards.EmployeeId, Ctx.EmployeeId)))
      .returning()
    if (!Award) throw await AwardDecisionError(Tx, Ctx, AwardId)
    await Tx.insert(PayrollAdjustments).values({ TenantId: Ctx.TenantId, EmployeeId: Award.EmployeeId, Amount: Award.AmountMinor,
      PayItemCode: Award.PayItemCode, Reason: `Incentive ${Award.Period}`, SourceType: "IncentiveAward", SourceId: Award.Id, CreatedBy: Ctx.UserId })
      .onConflictDoNothing()
    return Award
  })
}
```

Rounding is once on the summed numerator, so slices do not round separately. `AwardDecisionError` re-reads the award within tenant and scope: missing → `404`, own or prepared by the caller → `403 INCENTIVE_SELF_APPROVAL`, other status → `409 ALREADY_DECIDED`.

## Verify

- [ ] `[M]` Re-approving or retrying approval creates one payroll adjustment (unique on the source).
- [ ] `[M]` A salesperson session cannot read another's statement (404).
- [ ] `[S]` Tier fixtures at the boundary and one piaster either side match the plan for both methods.
- [ ] `[S]` A refund after payment yields a negative award in the refund's period, never an edit.
- [ ] `[A]` A quarterly true-up equals the quarterly calculation minus the monthly advances.

## Pitfalls

- **Commission on invoiced amounts with VAT inside** → paying commission on tax and unpaid invoices → net collected base by default.
- **Editing a paid award after a refund** → payroll and statements disagree → negative award later.
- **Bonus typed as a payslip line by hand** → no approval, wrong tax flags → award → adjustment with a pay item.

## Related

`domains/hr/payroll-runs.md` · `domains/hr/payslips.md` · `domains/hr/income-tax-egypt.md` · `backend/data/money.md` · `domains/hr/end-of-service.md` · `domains/accounting/accounts-receivable.md`
