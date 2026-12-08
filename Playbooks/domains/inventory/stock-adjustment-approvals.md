# Stock adjustment approvals

- **Situation:** "تسوية مخزنية", correcting a quantity outside a full count, found stock, a receipt entered twice by mistake, samples given away, who may adjust stock and up to what value, "the storekeeper keeps adjusting the same item", adjustments that need the manager's approval, auditors asking who changed stock and why.
- **Skip when:** the difference comes from a physical count (`domains/inventory/stock-counts.md` posts the variance with its own approval); known damage, expiry or theft (`domains/inventory/scrap-write-offs.md`); the wrong document can be reversed by its own reversal (a cancelled receipt reverses its `Receive` movements).
- **Decision:** a manual adjustment is a document of signed lines with a reason code and a note; its value is estimated at submit from the ledger, and a per-role policy decides whether it posts at once or waits for approval, counting the requester's other adjustments submitted in that branch the same Cairo day so splitting cannot dodge the limit; posting writes `Adjustment` movements (`IssueAtAverage` for decreases, `ReceiveAtCost` at the current average for increases) and one journal entry to the adjustment account, in one transaction. Limits, reason codes and the cost rule for increases are defaults when the project has none; movements instead of edits, server-side policy and maker-checker above the limit are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One manager adjusts; reason and note required; audit trail |
| Standard | Per-role value and quantity limits, approval above them, anti-splitting, journal entry per adjustment |
| Advanced | Two-level approval by value, adjustment analytics per user and item, automatic count task after repeated adjustments |

## Rules

### Minimum — always, never cut

- No screen edits `Quantity`. Every change is a `StockAdjustments` document with lines `(VariantId, Delta, ReasonCode, Note)`, posted as `Reason = 'Adjustment'` movements with `ReferenceType = 'StockAdjustmentLine'` (`domains/inventory/stock-ledger.md`).
- `Delta` is a non-zero integer with `|Delta| ≤ 1,000,000` base units; `ReasonCode` from a closed list (`DataEntryError`, `FoundStock`, `SampleGiven`, `InternalUse`, `Migration`); `Note` 5–500 characters; at most 200 lines, a variant once → else `400 VALIDATION_FAILED` with `Details`.
- Permission `Inventory.Adjust` is checked on the server per branch; branch, variant and document ids of another tenant or outside the user's branches → `404`.
- A decrease is guarded like a sale: it cannot take `Quantity − Reserved` below zero → `409 OUT_OF_STOCK` (unless the branch allows negative stock, `domains/inventory/negative-stock-policy.md`).
- Who, when, which document and the before/after quantity are in the audit log (`backend/data/audit-log.md`).

### Standard — adds

- Estimated value per line at submit: `|Delta| × ValueMinor ÷ Quantity` half-up from `StockLevels`, computed in `numeric` (a `bigint` product overflows at large values); when `Quantity` is 0, the last receipt's unit cost (`TotalCostMinor ÷ Delta` of the latest `Receive` movement); with neither, the line needs a cost entered by a role with `Inventory.ViewCost`, else `409 ADJUSTMENT_COST_UNKNOWN`.
- `AdjustmentPolicies(TenantId, Role, MaxLineValueMinor, MaxDailyValueMinor)`: the document posts at once only if every line is within `MaxLineValueMinor` and the requester's same-day total for the branch (posted plus pending, by `SubmittedAt` in the Cairo day via `DayBounds`, never `CreatedAt`, or drafts made yesterday escape today's total) stays within `MaxDailyValueMinor`; otherwise it goes to approval (`backend/workflows/approvals.md`), requester ≠ approver, approver sends the `SubjectVersion` they saw.
- Increases post at the current average (`ReceiveAtCost` with `|Delta| × average`), so found stock never changes the item's average; an entered cost (when the average does not exist) is shown to the approver.
- Posting recomputes cost from the ledger at that moment; the estimate is kept for the record. The journal entry debits or credits `InventoryAdjustment` against `Inventory` through `PostDocument` (`SourceType = 'StockAdjustment'`, `Purpose = 'Adjustment'`, `domains/accounting/general-ledger.md`).
- `Migration` adjustments (opening stock) are allowed only for a role with `Inventory.Migrate` and post against the opening-balance account (`domains/accounting/opening-balances-migration.md`).

### Advanced — adds

- Two approval levels above a second value limit.
- Three adjustments of the same variant and branch in 30 days create a count task for it (`domains/inventory/stock-counts.md`).
- A report per user: count and value of adjustments by reason, with increases and decreases shown separately, never netted.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Storekeeper limit 1,000.00 a line; adjustment −3 at average 200.00 | 60,000 ≤ 100,000: posts at once |
| Daily limit 1,500.00; the same storekeeper submits five adjustments of −3 at average 200.00 in one day | 60,000, then 120,000; the third would reach 180,000 > 150,000, so it and later ones go to approval |
| Increase +5 of an item with no stock and no receipt history | `409 ADJUSTMENT_COST_UNKNOWN` until a permitted role enters a cost |
| Approver approves after the requester changed the quantity | `409 SUBJECT_CHANGED` with the current lines (`backend/workflows/approvals.md`) |
| Decrease of 8 when 10 on hand and 4 reserved | `409 OUT_OF_STOCK`; reserved units are not adjusted away silently |
| Average changes between submit and posting | Posted at the cost at posting; the estimate stays on the document |
| Adjustment id of another tenant, or variant of another branch | `404` |
| `Delta` `0`, `1.5`, `"10"` as text, 2^53 | `400 VALIDATION_FAILED` at the edge |
| Draft created yesterday, submitted at 23:58 Cairo today | Counts in today's total: the bucket is the Cairo day of `SubmittedAt`, via `DayBounds`, DST-aware |
| Data at 100× (300 branches, 20,000 adjustments a day) | Same-day total reads index `(TenantId, BranchId, CreatedBy, SubmittedAt)`; one estimate query per document joins lines to `StockLevels` by primary key |
| Twice / parallel: two approvers approve the last step together | Guarded step update lets one decide; one posting, one set of movements |
| Twice / parallel: requester submits two documents at once to stay under the daily limit | Submissions lock the requester's policy row (`FOR UPDATE`) before summing, so the second sees the first and goes to approval |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RouteAdjustment(Tx: Tx, Ctx: Ctx & { Role: string }, AdjustmentId: string, BranchId: string, Today: string) {
  const [Policy] = await Tx.select({ MaxLine: AdjustmentPolicies.MaxLineValueMinor, MaxDaily: AdjustmentPolicies.MaxDailyValueMinor }).from(AdjustmentPolicies)
    .where(and(eq(AdjustmentPolicies.TenantId, Ctx.TenantId), eq(AdjustmentPolicies.Role, Ctx.Role))).for("update")
  if (!Policy) throw new AppError("FORBIDDEN", 403)
  const Lines = await Tx.execute<{ LineId: string; EstimateMinor: string | null }>(sql`
    SELECT L."Id" AS "LineId",
      (CASE WHEN S."Quantity" > 0 THEN ROUND(ABS(L."Delta")::numeric * S."ValueMinor" / S."Quantity")
           ELSE ABS(L."Delta") * COALESCE(L."EnteredUnitCostMinor", (SELECT M."TotalCostMinor" / M."Delta" FROM "StockMovements" M
             WHERE M."TenantId" = L."TenantId" AND M."BranchId" = ${BranchId} AND M."ProductId" = L."VariantId" AND M."Reason" = 'Receive'
             ORDER BY M."CreatedAt" DESC LIMIT 1)) END)::text AS "EstimateMinor"
    FROM "StockAdjustmentLines" L
    LEFT JOIN "StockLevels" S ON S."TenantId" = L."TenantId" AND S."BranchId" = ${BranchId} AND S."ProductId" = L."VariantId"
    WHERE L."TenantId" = ${Ctx.TenantId} AND L."AdjustmentId" = ${AdjustmentId}`)
  if (Lines.some((L) => L.EstimateMinor === null)) throw new AppError("ADJUSTMENT_COST_UNKNOWN", 409, { LineIds: Lines.filter((L) => L.EstimateMinor === null).map((L) => L.LineId) })
  const Estimates = Lines.map((L) => BigInt(L.EstimateMinor as string))
  const Total = Estimates.reduce((S, V) => S + V, 0n)
  const { Start, End } = DayBounds(Today, Ctx.Zone)
  const [Day] = await Tx.execute<{ Sum: string }>(sql`
    SELECT COALESCE(SUM("EstimatedValueMinor"), 0) AS "Sum" FROM "StockAdjustments"
    WHERE "TenantId" = ${Ctx.TenantId} AND "BranchId" = ${BranchId} AND "CreatedBy" = ${Ctx.UserId}
      AND "Status" IN ('PendingApproval', 'Approved', 'Posted') AND "SubmittedAt" >= ${Start} AND "SubmittedAt" < ${End} AND "Id" <> ${AdjustmentId}`)
  const AutoPost = Estimates.every((V) => V <= Policy.MaxLine) && BigInt(Day.Sum) + Total <= Policy.MaxDaily
  const Moved = await Tx.update(StockAdjustments).set({ EstimatedValueMinor: Total, Status: AutoPost ? "Approved" : "PendingApproval", SubmittedAt: sql`now()`, SubjectVersion: sql`${StockAdjustments.SubjectVersion} + 1` })
    .where(and(eq(StockAdjustments.TenantId, Ctx.TenantId), eq(StockAdjustments.Id, AdjustmentId), eq(StockAdjustments.Status, "Draft"), eq(StockAdjustments.CreatedBy, Ctx.UserId)))
    .returning({ Id: StockAdjustments.Id })
  if (Moved.length === 0) throw new AppError("INVALID_STATE", 409)
  return { AutoPost, EstimatedValueMinor: String(Total) }
}
```

The policy row lock serialises one role's submissions per tenant, so two parallel documents cannot both see the old daily total; it is held only for this short transaction. When `AutoPost` is true the caller posts in the same transaction; otherwise it creates the approval steps. Signed `Delta` is used with `ABS` for the estimate only; posting uses the sign. `ROUND` on a positive `numeric` is half-up; the result travels as text into `BigInt`. `Today` is the server's Cairo date, so `SubmittedAt` (set to `now()` here) falls inside the summed day.

Other stacks: the same policy check fits any ERP-style "stock reconciliation" document; keep the daily sum, which off-the-shelf approval rules rarely have.

## Verify

- [ ] `[M]` No endpoint can set `Quantity` directly; every change has an adjustment line and a movement.
- [ ] `[M]` A user without `Inventory.Adjust` gets 403, a branch outside their list 404, and nothing posts.
- [ ] `[S]` Five small same-day adjustments by one user cross the daily limit and go to approval.
- [ ] `[S]` Found stock enters at the current average; the average is unchanged.
- [ ] `[S]` The journal entry equals the sum of the movements' costs.
- [ ] `[A]` A third adjustment of the same item in 30 days creates a count task.

## Pitfalls

- **Per-document limit only** → one large loss entered as ten small adjustments → same-day total per user.
- **Increase entered at a typed cost** → the item's average jumps and margins move → current average by default.
- **Approval of a quantity the approver never saw** → edits after approval → `SubjectVersion`.
- **Adjustments used to "fix" a count difference** → the variance report misses it → post counts through the count.

## Related

`domains/inventory/stock-ledger.md` · `domains/inventory/inventory-valuation.md` · `backend/workflows/approvals.md` · `domains/inventory/stock-counts.md` · `domains/inventory/scrap-write-offs.md` · `backend/data/audit-log.md` · `domains/accounting/general-ledger.md` · `backend/data/time-zones.md`
