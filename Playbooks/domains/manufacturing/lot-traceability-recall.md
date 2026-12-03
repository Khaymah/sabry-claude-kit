# Lot genealogy, traceability and recall

- **Situation:** "which finished batches used supplier lot X?", "where did the flour in this bread batch come from?", recalling everything made from a contaminated input ("سحب تشغيلة من السوق"), mock recall drills for an audit or a food-safety certificate, mass balance of a lot, mixing tanks and silos where lots blend, rework that feeds a batch back into a later batch.
- **Skip when:** goods are bought and resold without transformation; then the batch-to-order trace and the single-level recall in `domains/inventory/batches-expiry.md` are enough.
- **Decision:** genealogy is written as stock moves, never reconstructed later: every consumption of a lot-tracked input adds its quantity to `LotInputs(ProductionOrderId, BatchId)` and every lot-tracked receipt adds to `LotOutputs(ProductionOrderId, BatchId)` in the same transaction, so the order is the link between input and output lots (a deliberate superset: every output of an order is linked to every input of it); traces are recursive queries over those two tables with `UNION` so cycles and diamonds end, and a recall marks the whole forward trace `Recalled` in one transaction, then builds the customer list in a job. Trace depth, drill time targets and who may recall come from the owner's QA manager; confirm regulatory recall duties with the owner's lawyer.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One production level; trace from a supplier lot to finished lots and customers |
| Standard | Multi-level genealogy, forward and backward trace, recall across branches, mass balance |
| Advanced | Receipt-level precision, silos and continuous blending, mock-recall drills with timing, regulator exports |

## Rules

### Minimum — always, never cut

- A lot-tracked component is never consumed without a batch: a backflush or issue line without `BatchId` → `400 VALIDATION_FAILED`; there is no "unknown lot" bucket in production.
- `LotInputs` and `LotOutputs` are upserted with relative quantities (`ON CONFLICT … SET "Quantity" = "Quantity" + $q`) in the same transaction as the `Consumption` / `Production` movement; a material return lowers `LotInputs` the same way, never below zero.
- Genealogy rows are never deleted; a reversed receipt lowers the quantity and keeps the row, because a link that once existed still matters for a recall.
- Every trace and recall query carries the tenant filter at each recursion step; a batch id of another tenant → `404`, and a trace never crosses tenants.
- Recall is a permission checked on the server (`backend/auth/rbac.md`), needs a reason (1–500 chars) and is audited (`backend/data/audit-log.md`).

### Standard — adds

- Forward trace (where used): batch → orders in `LotInputs` → their `LotOutputs` → repeat. Backward trace (where from): the reverse. Both use `WITH RECURSIVE … UNION` (not `UNION ALL`), so each batch appears once even with cycles or shared parents.
- Recall: one transaction sets `Status = 'Recalled'` on every batch in the forward trace, in every branch; picks and production issues already exclude non-`Active` batches (`domains/inventory/batches-expiry.md`), and reservations on them are released (`domains/inventory/reservations.md`).
- Open production orders that consumed a recalled input are flagged and their remaining output receipts go to `Quarantine`, not to sellable stock.
- The customer list (who received which recalled batch, from `Sale` and transfer movements with `BatchId`) is built by a job after commit (`backend/reliability/background-jobs.md`), with branch, quantity and date; retail sales with no named customer are listed per branch and day.
- Mass balance per lot: produced (or received) = consumed + sold + on hand + scrapped ± adjustments; a lot that does not balance is shown in red on the recall report, never hidden.
- One active recall per root batch (partial unique index `WHERE "Status" = 'Active'`); repeating it returns the existing recall.

### Advanced — adds

- Receipt-level precision: when issues are per receipt (backflush), link inputs to the output lot of that receipt only, narrowing the recall; order-level links stay as the fallback.
- Silos and tanks: the vessel itself is a lot from one cleaning to the next; every fill and draw is a movement on it, so blends trace through it.
- Mock recall drills are timed from request to complete customer list; the result and duration are stored for the auditor.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Supplier flour lot F1 → dough lots D1, D2 → bread lots B1–B6 → 40 customers | Forward trace returns D1, D2, B1–B6; all marked `Recalled`; job lists 40 customers |
| Order consumed lots A and B and produced X and Y | Recall of A recalls X and Y (superset); at Advanced with receipt-level links, only the lots made from A |
| Rework feeds batch X back into a later order that produces X2, which is reworked into X again | `UNION` stops the loop; each batch once |
| Backflush of a lot-tracked component with no batch picked | `400 VALIDATION_FAILED`; nothing consumed |
| Recall while a production order is issuing the same input lot | Both lock the batch row; if the recall commits first the issue no longer finds the lot and gets `409 OUT_OF_STOCK` |
| Receipt reversed after a recall started | `LotOutputs` quantity lowered, row kept; the recalled batch stays `Recalled` |
| Lot produced 1,000, sold 700, on hand 250, scrapped 30 | Mass balance off by 20; flagged on the recall report for investigation |
| Batch id of another tenant in a trace or recall request | `404`; no rows touched |
| Data at 100× (40 million genealogy rows, trace 8 levels deep over 5,000 lots) | Indexes `LotInputs (TenantId, BatchId)`, `LotInputs (TenantId, ProductionOrderId)`, same pair on `LotOutputs`; `UNION` visits each batch once; `statement_timeout` 30 s; the customer list is a job |
| Twice / parallel: two QA users recall the same root batch | Partial unique index lets one create the recall; the other receives the existing recall id; batches updated once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RecallForward(Ctx: TCtx, RootBatchId: string, Reason: string) {
  const Clean = Reason.trim()
  if (Clean.length < 1 || Clean.length > 500) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Reason", Code: "length" }])
  return db.transaction(async (Tx) => {
    const [Recall] = await Tx.insert(Recalls).values({ TenantId: Ctx.TenantId, RootBatchId, Reason: Clean, Status: "Active", CreatedBy: Ctx.UserId })
      .onConflictDoNothing().returning({ Id: Recalls.Id })
    if (!Recall) {
      const [Existing] = await Tx.select({ Id: Recalls.Id }).from(Recalls)
        .where(and(eq(Recalls.TenantId, Ctx.TenantId), eq(Recalls.RootBatchId, RootBatchId), eq(Recalls.Status, "Active")))
      return { RecallId: Existing.Id, Existing: true }
    }
    await Tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
    const Hit = await Tx.execute(sql`
      WITH RECURSIVE T("BatchId") AS (
        SELECT "Id" FROM "Batches" WHERE "TenantId" = ${Ctx.TenantId} AND "Id" = ${RootBatchId}
        UNION
        SELECT O."BatchId" FROM T
        JOIN "LotInputs" I ON I."TenantId" = ${Ctx.TenantId} AND I."BatchId" = T."BatchId"
        JOIN "LotOutputs" O ON O."TenantId" = ${Ctx.TenantId} AND O."ProductionOrderId" = I."ProductionOrderId"
      )
      UPDATE "Batches" B SET "Status" = 'Recalled'
      FROM T WHERE B."TenantId" = ${Ctx.TenantId} AND B."Id" = T."BatchId"
      RETURNING B."Id"`)
    if (Hit.length === 0) throw new AppError("BATCH_NOT_FOUND", 404)
    await EnqueueMany(Tx, Ctx.TenantId, [
      { Name: "ReleaseRecalledReservations", Data: { RecallId: Recall.Id }, DedupeKey: `recall-release:${Recall.Id}` },
      { Name: "BuildRecallCustomerList", Data: { RecallId: Recall.Id }, DedupeKey: `recall-list:${Recall.Id}` },
    ])
    return { RecallId: Recall.Id, Existing: false, Batches: Hit.length }
  })
}
```

The trace and the status change are one statement, so no batch made from the root can be picked between "find" and "block". The insert of the active recall is the idempotency guard; a missing or foreign root rolls it back with `404`. Reservations are released by a job because picks already ignore recalled batches; correctness does not wait for it. A recall that must also hold everything made from an input still in WIP relies on the open-order flag, not on this statement. No path array or cycle guard is needed: `UNION` drops batches already produced (tested with a rework loop X → X2 → X).

Other stacks: graph databases are not needed; two indexed link tables and a recursive CTE trace millions of rows in Postgres.

## Verify

- [ ] `[M]` A lot-tracked component cannot be consumed without a batch.
- [ ] `[M]` A recall request with another tenant's batch id changes nothing and returns `404`.
- [ ] `[S]` A three-level trace finds every finished lot made from a supplier lot, including through a sub-assembly order.
- [ ] `[S]` A genealogy loop created by rework does not hang the trace.
- [ ] `[A]` A mock recall over 8 levels and 5,000 lots completes the customer list within the owner's target.

## Pitfalls

- **Genealogy rebuilt from movements at recall time** → slow and incomplete when references changed → link tables written with the movement.
- **`UNION ALL` in the recursive trace** → infinite loop on rework cycles, path explosion on diamonds → `UNION`.
- **Allowing "lot unknown" consumption to keep the line running** → the recall cannot be scoped and widens to everything → block it.
- **Recalled batches returned to sellable after investigation by editing status** → no record of why → release through an approved, audited action.

## Related

`domains/inventory/batches-expiry.md` · `domains/inventory/reservations.md` · `domains/manufacturing/production-orders.md` · `domains/manufacturing/quality-control-ncr.md` · `domains/manufacturing/batch-process-recipes.md` · `backend/data/hierarchies-trees.md` · `backend/reliability/background-jobs.md`
