# Purchase requisitions

- **Situation:** an employee or department asks to buy something (طلب شراء): items or services with quantity, estimated price, cost centre and needed-by date; the manager approves; purchasing turns approved requests into purchase orders, several requests into one order, one request split over two suppliers; "the request was ordered twice", "the PO came in 40% above the request", "who asked for this?".
- **Skip when:** the buyer raises purchase orders directly and nobody else requests purchases (`domains/inventory/purchase-orders-receiving.md` plus `domains/procurement/approval-limits.md`); site material requests on construction projects (`domains/construction/site-material-requests.md`).
- **Decision:** a requisition is a numbered document of lines (category, item or description, integer quantity in base units, estimated unit price, cost centre, needed-by date) approved through `backend/workflows/approvals.md` on its estimate; purchasing converts approved lines into PO lines by a guarded relative update of each line's `OrderedQuantity` (never above the approved quantity), so a line cannot be ordered twice, and the PO keeps a reference to every requisition line it covers. Statuses, the price tolerance, the quote threshold and codes are defaults when the project has none and the owner's policy wins; guarded conversion, no self-approval, integer money and the tenant and cost-centre scope are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Requests with lines, one approval, conversion to a PO |
| Standard | Approval by amount, budget visibility, several requests per PO, partial conversion, price tolerance, RFQ threshold |
| Advanced | Pre-commitment of budget at approval, catalogue items with contract prices, punch-out, demand consolidation across branches |

## Rules

### Minimum — always, never cut

- `PurchaseRequisitions(Id, TenantId, Number, RequesterId, CostCentreId, Status, Version, EstimateMinor, Currency, SubmittedAt)` and `PurchaseRequisitionLines(Id, TenantId, RequisitionId, CategoryId, VariantId?, Description, Quantity, OrderedQuantity, EstUnitPriceMinor, NeededBy date)` with `CHECK ("OrderedQuantity" BETWEEN 0 AND "Quantity")`; `Number` from `NextNumber(Tx, TenantId, "PurchaseRequisition", Year)` taken last in the transaction (`backend/data/ids-and-numbers.md`).
- Statuses `Draft → Submitted → Approved → PartiallyOrdered → Ordered`, plus `Rejected`, `Cancelled`, `Closed` (closed short with a reason); every move is a guarded update (`backend/workflows/state-machines.md`).
- The requester can never approve their own request (`403 SELF_APPROVAL_FORBIDDEN`); the requester stays barred on the resulting PO (`ExcludedUserIds` in `domains/procurement/approval-limits.md`).
- Conversion: `UPDATE "PurchaseRequisitionLines" SET "OrderedQuantity" = "OrderedQuantity" + $q WHERE "TenantId" = $t AND "Id" = $l AND "OrderedQuantity" + $q <= "Quantity"` joined to a requisition in `Approved` or `PartiallyOrdered`; a missed line → `409 PR_LINE_OVER_ORDERED` with the remaining quantity. Each PO line stores `RequisitionLineId`.
- Validation at the edge: quantity integer 1–1,000,000 in base units (`backend/data/units-of-measure.md`), estimated price a positive integer within 15 digits, description 1–500 characters, at most 200 lines, `NeededBy` not before today in the tenant zone → else `400 VALIDATION_FAILED` per line.
- Requesters read their own requests; approvers read what is routed to them; buyers read approved lines for their categories and branches; anything else, or another tenant's id → `404`.

### Standard — adds

- Approval amount = the request's estimate (gross), routed by the same bands as POs, Type `PurchaseRequisition`; quantity or price increases and cost-centre changes after submit start a new round, decreases and notes do not.
- The approver screen shows the cost centre's available budget (`BudgetMinor − ConsumedMinor − CommittedMinor` from `domains/accounting/budgets.md`); the hard commitment happens when the PO is approved, not here, so the same money is never committed twice.
- Supplier choice: the requester may suggest one, the buyer decides; lines whose combined estimate reaches the quote threshold (default 20,000.00 EGP for 3 quotes, owner's bands as dated rows) are converted only through an awarded RFQ (`domains/procurement/rfq-tendering.md`) → else `409 RFQ_REQUIRED`.
- The PO built from approved lines skips a second approval only when its total is within the approved estimate plus tolerance (default 10%), same cost centre and currency; anything above goes through full PO routing.
- Cancelling a PO line releases its quantity with a relative decrement on the requisition line in the same transaction; the requisition status is recomputed from its lines (all ordered → `Ordered`, some → `PartiallyOrdered`).
- A soft duplicate warning (same requester, same item or description key, same quantity within 7 days) needs a confirm with a reason, audited.

### Advanced — adds

- Pre-commitment: approval reserves `PreCommittedMinor` on the budget line; conversion moves it to `CommittedMinor` and cancellation releases it, each once per line.
- Catalogue lines priced from active contracts or supplier price lists (`domains/inventory/supplier-price-lists.md`) skip the quote threshold.
- A buyer workbench groups approved lines by category and supplier across branches into one consolidated PO.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Line of 120, buyer orders 100 on PO A, then 30 on PO B | Second conversion → `409 PR_LINE_OVER_ORDERED { Remaining: 20 }` |
| PO A cancelled after the line was fully ordered | `OrderedQuantity` drops by 100 in the cancel transaction; requisition back to `PartiallyOrdered`, line convertible again |
| Requester raises quantity from 10 to 15 after level 1 approved | New round; approvers notified; conversion blocked until approved again → `409 PR_NOT_APPROVED` |
| Lines totalling 35,000 EGP converted straight to a PO | `409 RFQ_REQUIRED`; conversion only via an awarded RFQ |
| PO price comes in 25% above the estimate | PO goes through full approval routing; the approver sees the estimate next to the price |
| `NeededBy` yesterday, quantity `0` or `2.5`, 300 lines | `400 VALIDATION_FAILED` with each failing line |
| Buyer of branch A opens a requisition of branch B, or another tenant's id | `404 PR_NOT_FOUND` |
| Requisition rejected after the buyer started a draft PO from it | Conversion re-checks status in its guarded update → `409 PR_NOT_APPROVED`; the draft PO line is refused |
| Data at 100×: 300k open requisition lines, buyer queue | Partial index on lines `("TenantId", "CategoryId", "NeededBy") WHERE "OrderedQuantity" < "Quantity"`, joined to requisitions in `Approved`/`PartiallyOrdered`; keyset pages of 50 |
| Twice / parallel: two buyers convert all 10 units of the same line at once | The line lock makes the second wait; it then sees 0 left → `409 PR_LINE_OVER_ORDERED { Remaining: 0 }`; never 2× quantity on order |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ConvertToPoLines(Tx: TTx, Ctx: TCtx, PurchaseOrderId: string, Lines: { RequisitionLineId: string; Quantity: number }[]) {
  if (Lines.length === 0 || Lines.length > 200 || new Set(Lines.map((L) => L.RequisitionLineId)).size !== Lines.length
    || Lines.some((L) => !IsUuid(L.RequisitionLineId) || !Number.isSafeInteger(L.Quantity) || L.Quantity < 1 || L.Quantity > 1_000_000))
    throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "invalid", Params: { MaxLines: 200 } }])
  const Sorted = [...Lines].sort((A, B) => A.RequisitionLineId.localeCompare(B.RequisitionLineId))
  const Locked = await Tx.select({ Id: PurchaseRequisitionLines.Id, Status: PurchaseRequisitions.Status,
    Remaining: sql<number>`${PurchaseRequisitionLines.Quantity} - ${PurchaseRequisitionLines.OrderedQuantity}` }).from(PurchaseRequisitionLines)
    .innerJoin(PurchaseRequisitions, and(eq(PurchaseRequisitions.TenantId, PurchaseRequisitionLines.TenantId), eq(PurchaseRequisitions.Id, PurchaseRequisitionLines.RequisitionId)))
    .where(and(eq(PurchaseRequisitionLines.TenantId, Ctx.TenantId), inArray(PurchaseRequisitionLines.Id, Sorted.map((L) => L.RequisitionLineId))))
    .orderBy(PurchaseRequisitionLines.Id).for("update", { of: PurchaseRequisitionLines })
  const ById = new Map(Locked.map((R) => [R.Id, R]))
  for (const L of Sorted) {
    const Row = ById.get(L.RequisitionLineId)
    if (!Row) throw new AppError("PR_NOT_FOUND", 404)
    if (Row.Status !== "Approved" && Row.Status !== "PartiallyOrdered") throw new AppError("PR_NOT_APPROVED", 409)
    if (L.Quantity > Row.Remaining) throw new AppError("PR_LINE_OVER_ORDERED", 409, { LineId: L.RequisitionLineId, Remaining: Row.Remaining })
  }
  const Values = sql.join(Sorted.map((L) => sql`(${L.RequisitionLineId}::uuid, ${L.Quantity}::int)`), sql`, `)
  const Updated = await Tx.execute<{ Id: string; RequisitionId: string; VariantId: string | null; Description: string; Quantity: number; EstUnitPriceMinor: string }>(sql`
    UPDATE "PurchaseRequisitionLines" AS L SET "OrderedQuantity" = L."OrderedQuantity" + V."Quantity"
    FROM (VALUES ${Values}) AS V("Id", "Quantity"), "PurchaseRequisitions" AS R
    WHERE L."Id" = V."Id" AND L."TenantId" = ${Ctx.TenantId} AND R."TenantId" = ${Ctx.TenantId} AND R."Id" = L."RequisitionId"
      AND R."Status" IN ('Approved', 'PartiallyOrdered') AND L."OrderedQuantity" + V."Quantity" <= L."Quantity"
    RETURNING L."Id", L."RequisitionId", L."VariantId", L."Description", V."Quantity", L."EstUnitPriceMinor"::text`)
  if (Updated.length !== Sorted.length) throw new AppError("PR_LINE_OVER_ORDERED", 409)
  await Tx.insert(PurchaseOrderLines).values(Updated.map((U) => ({
    TenantId: Ctx.TenantId, PurchaseOrderId, RequisitionLineId: U.Id, VariantId: U.VariantId, Description: U.Description,
    OrderedQuantity: U.Quantity, ReceivedQuantity: 0, UnitCostMinor: BigInt(U.EstUnitPriceMinor),
  })))
  const RequisitionIds = [...new Set(Updated.map((U) => U.RequisitionId))].sort()
  await Tx.execute(sql`
    UPDATE "PurchaseRequisitions" AS R SET "Status" = CASE WHEN S."Open" = 0 THEN 'Ordered' ELSE 'PartiallyOrdered' END
    FROM (SELECT "RequisitionId", count(*) FILTER (WHERE "OrderedQuantity" < "Quantity") AS "Open" FROM "PurchaseRequisitionLines"
          WHERE "TenantId" = ${Ctx.TenantId} AND "RequisitionId" IN ${RequisitionIds} GROUP BY "RequisitionId") AS S
    WHERE R."TenantId" = ${Ctx.TenantId} AND R."Id" = S."RequisitionId" AND R."Status" IN ('Approved', 'PartiallyOrdered')`)
}
```

It runs in the transaction that holds the draft PO's row lock; the buyer then sets the real price on each PO line before submitting it. The lines are locked in id order first, so two conversions sharing lines wait instead of deadlocking, and the second sees the first's `OrderedQuantity`; each line then gets its own answer (another tenant's → `404`, unapproved → `409 PR_NOT_APPROVED`, too little left → `409 PR_LINE_OVER_ORDERED { Remaining }`), and any failure rolls the whole conversion back. The guarded update stays as the last check. The RFQ threshold and the buyer's category and branch scope are checked before this call.

## Verify

- [ ] `[M]` Two parallel conversions of one 10-unit line, 10 each: one succeeds, `OrderedQuantity` = 10.
- [ ] `[M]` The requester cannot approve their own requisition, nor the PO made from it.
- [ ] `[S]` Cancelling a PO line returns the quantity to the requisition line once, also when the cancel is retried.
- [ ] `[S]` A 35,000 EGP requisition cannot be converted without an awarded RFQ.
- [ ] `[A]` Pre-commitment plus PO commitment never counts the same line twice in budget reports.

## Pitfalls

- **Requisition marked "ordered" by a flag** → a second buyer orders the same need again → quantity counter with a guarded increment.
- **Committing budget at requisition and again at PO** → budgets look exhausted while money is unspent → commit once, at the PO (or move a pre-commitment).
- **Requester picks the supplier and the price** → the control becomes a formality → buyer selection, RFQ above the threshold.

## Related

`backend/workflows/approvals.md` · `domains/procurement/approval-limits.md` · `domains/procurement/rfq-tendering.md` · `domains/inventory/purchase-orders-receiving.md` · `domains/accounting/budgets.md` · `backend/data/units-of-measure.md`
