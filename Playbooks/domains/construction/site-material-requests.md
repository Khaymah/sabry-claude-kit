# Site material requests

- **Situation:** the site asks for materials (طلب مواد / طلب صرف): rebar, cement, blocks, tiles against the project's budgeted quantities; approval, fulfilment from the central store or by purchase delivered to site, partial deliveries, issuing materials to our crews or to a subcontractor (charged or free-issue), site stock and returns, wastage; "الموقع طالب حديد اكتر من المقايسة", "المواد اتصرفت لمقاول الباطن ومتخصمتش".
- **Skip when:** materials are always bought by the subcontractor and never pass through our stores; the request is then only a note on the daily report.
- **Decision:** each site has its own warehouse in the stock ledger; a request line is approved against the remaining budgeted quantity for its material and cost code (budget × (1 + wastage allowance) − already approved), tracked in a usage row changed by guarded relative updates, so parallel requests cannot pass the budget; fulfilment (store transfer or purchase delivered to site) and issue to work are separate stock movements, and an issue to a subcontractor that the contract makes chargeable creates exactly one back-charge for his next certificate. Statuses, the wastage allowance, approval levels and codes the owner or the project already uses win over these defaults; integer base quantities, the guarded updates and the tenant and site scope are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One store, requests approved by the project manager, issues recorded |
| Standard | Site warehouses, budget checks, store transfers and direct purchases to site, subcontractor back-charges |
| Advanced | Many sites, consumption vs theoretical reports, client free-issue materials, weighbridge receipts |

## Rules

### Minimum — always, never cut

- Quantities in the material's base unit as integers (rebar in kg, cement in bags or kg, as the material defines); a line stores the unit entered, the quantity in it and the factor (`backend/data/units-of-measure.md`).
- `MaterialRequests (TenantId, ProjectId, SiteId, Number, Status, NeededBy date, RequestedBy, Version)`; `MaterialRequestLines (TenantId, RequestId, MaterialId, CostCode, QtyBase, ApprovedQtyBase, FulfilledQtyBase)` with `CHECK ("FulfilledQtyBase" <= "ApprovedQtyBase")`.
- Status: `Draft → Submitted → Approved → PartlyFulfilled → Fulfilled`, or `Rejected` / `Cancelled`; guarded `UPDATE … WHERE "Status" = <expected>`; the requester does not approve his own request.
- Each site's stock lives in a site warehouse of the stock ledger; every receipt, transfer, issue and return is a movement referencing the request line or issue (`domains/inventory/stock-ledger.md`), and the warehouse never goes negative (`409 OUT_OF_STOCK`).
- Every read and write filters `TenantId` and the user's sites (`backend/auth/scoped-access.md`); a site id the user does not hold is `404`.

### Standard — adds

- `MaterialBudgetUsage (TenantId, ProjectId, MaterialId, CostCode, BudgetQtyBase, WastageBps, ApprovedQtyBase)`, unique on the key; approval adds the line with `UPDATE … SET "ApprovedQtyBase" = "ApprovedQtyBase" + $1 WHERE "ApprovedQtyBase" + $1 <= "BudgetQtyBase" * (10000 + "WastageBps") / 10000 RETURNING`; no row → `409 MATERIAL_OVER_BUDGET` with the remaining quantity. A user with the over-budget permission approves above it with a reason, recorded on the line.
- Budget quantities come from the cost budget's material lines (`domains/construction/project-costing-budget-actual.md`); a variation that adds work raises them through the budget revision, never by editing usage rows.
- Fulfilment from the central store is an inventory transfer to the site warehouse (`domains/inventory/transfers.md`); the line's `FulfilledQtyBase` rises by the **received** quantity with a guarded relative update; above approved → `409 OVER_FULFILMENT`.
- Fulfilment by purchase: the approved remainder becomes a purchase request and PO delivered to the site warehouse; the site's goods receipt fulfils the line (`domains/inventory/purchase-orders-receiving.md`).
- Issue to work: `MaterialIssues (TenantId, SiteId, MaterialId, QtyBase, CostCode, IssuedTo, SubcontractorId, Chargeable, ChargeRateMinor)` moves stock out of the site warehouse and charges the cost code at the valuation cost. A chargeable issue to a subcontractor creates one `ClaimDeductions` back-charge source keyed `('MaterialIssue', IssueId)` (`domains/construction/subcontractor-progress-claims.md`).
- Returns from site (surplus, cancelled work) are movements back to the store with the issue reference; a returned chargeable issue reverses its back-charge if it is not yet certified, else the next certificate corrects it.

### Advanced — adds

- Consumption vs theoretical: issued quantity per material and cost code vs certified work quantity × consumption norm; wastage above the allowance is reported per site and subcontractor.
- Client free-issue materials (مواد موردة من المالك) are tracked by quantity in their own warehouse at zero cost and reconciled with the client at the final account.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Rebar budget 400 t, wastage 3% (412 t), 380 t already approved, request for 50 t | `409 MATERIAL_OVER_BUDGET` with 32 t remaining; approved only by the over-budget role with a reason |
| Request entered as `"2.5"` طن on a kg-based material | Stored as 2,500 kg with unit `TON`, factor 1,000; `"2.5005"` طن is `400 VALIDATION_FAILED` |
| 30 t sent from the store, weighbridge at site shows 29.6 t | Line fulfilled by 29.6 t; the 0.4 t shortfall stays on the transfer for investigation |
| Request cancelled after 30 of 50 t were delivered | Remaining 20 t cancelled; budget usage reduced by 20 t; delivered stock stays on site |
| Issue of 2 t to a subcontractor with materials chargeable | One back-charge source row; issuing again creates another issue, the same issue is never charged twice |
| Issue of 12 t from a site warehouse holding 10 t | `409 OUT_OF_STOCK`; nothing issued |
| Site engineer requests for a site he is not assigned to | `404 SITE_NOT_FOUND` |
| Quantity `0`, negative, or above 10^12 base units; 500 lines in one request | `400 VALIDATION_FAILED` (at most 200 lines) |
| Data at 100×: 300 requests a day with 40 lines each on 60 sites | Budget check is one guarded update per line on `MaterialBudgetUsage`, never a re-sum of all past requests; lists by `(TenantId, SiteId, Status, NeededBy)` |
| Twice / parallel: two approvers approve requests that together pass the budget | The guarded increment lets the first pass; the second gets `409 MATERIAL_OVER_BUDGET` |
| Twice / parallel: two storekeepers receive the same transfer line | Guarded relative update on `FulfilledQtyBase`; the second gets `409 OVER_FULFILMENT` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ApproveRequestLine(Tx: TTx, TenantId: string, Line: { Id: string; ProjectId: string; MaterialId: string; CostCode: string; QtyBase: bigint }, OverBudgetReason: string | null) {
  const Within = sql`${MaterialBudgetUsage.ApprovedQtyBase} + ${Line.QtyBase} <= ${MaterialBudgetUsage.BudgetQtyBase} * (10000 + ${MaterialBudgetUsage.WastageBps}) / 10000`
  const [Usage] = await Tx.update(MaterialBudgetUsage)
    .set({ ApprovedQtyBase: sql`${MaterialBudgetUsage.ApprovedQtyBase} + ${Line.QtyBase}` })
    .where(and(eq(MaterialBudgetUsage.TenantId, TenantId), eq(MaterialBudgetUsage.ProjectId, Line.ProjectId), eq(MaterialBudgetUsage.MaterialId, Line.MaterialId), eq(MaterialBudgetUsage.CostCode, Line.CostCode), OverBudgetReason ? sql`true` : Within))
    .returning({ Id: MaterialBudgetUsage.Id })
  if (!Usage) throw new AppError("MATERIAL_OVER_BUDGET", 409, { MaterialId: Line.MaterialId, Remaining: await RemainingBudget(Tx, TenantId, Line) })
  await Tx.update(MaterialRequestLines).set({ ApprovedQtyBase: Line.QtyBase, OverBudgetReason })
    .where(and(eq(MaterialRequestLines.TenantId, TenantId), eq(MaterialRequestLines.Id, Line.Id)))
}

export async function ReceiveForLine(Tx: TTx, TenantId: string, LineId: string, ReceivedQtyBase: bigint) {
  const [Row] = await Tx.update(MaterialRequestLines)
    .set({ FulfilledQtyBase: sql`${MaterialRequestLines.FulfilledQtyBase} + ${ReceivedQtyBase}` })
    .where(and(eq(MaterialRequestLines.TenantId, TenantId), eq(MaterialRequestLines.Id, LineId),
      sql`${MaterialRequestLines.FulfilledQtyBase} + ${ReceivedQtyBase} <= ${MaterialRequestLines.ApprovedQtyBase}`))
    .returning({ Id: MaterialRequestLines.Id })
  if (!Row) throw new AppError("OVER_FULFILMENT", 409)
}
```

The route passes `OverBudgetReason` only when the user holds the over-budget permission (checked on the server). A material with no usage row matches nothing and is refused for everyone until a budget revision adds its row (budget 0 is allowed), so every approval, even over budget, leaves a usage trace. `ApproveRequestLine` runs after the request's guarded `Submitted → Approved` update in the same transaction, so no line is approved, and counted against the budget, twice; both functions run beside the stock movement in that transaction.

## Verify

- [ ] `[M]` Issuing more than the site warehouse holds fails; no negative site stock exists.
- [ ] `[S]` 20 parallel approvals against a budget that fits 5 approve exactly 5.
- [ ] `[S]` A chargeable issue appears once as a back-charge on the subcontractor's next certificate.
- [ ] `[S]` Cancelling a partly fulfilled request returns only the unfulfilled quantity to the budget.
- [ ] `[A]` Consumption report: issued − theoretical per material equals the wastage shown.

## Pitfalls

- **Budget check by summing past requests in JS** → two approvals at once pass the budget → guarded increment on a usage row.
- **Marking the request fulfilled when the store sends** → materials lost in transit look delivered → fulfil on site receipt.
- **Issuing to subcontractors without a charge link** → materials given away → back-charge source on the issue.

## Related

`domains/inventory/stock-ledger.md` · `domains/inventory/transfers.md` · `domains/inventory/purchase-orders-receiving.md` · `backend/data/units-of-measure.md` · `domains/construction/subcontractor-progress-claims.md` · `domains/construction/project-costing-budget-actual.md` · `backend/data/concurrency.md`