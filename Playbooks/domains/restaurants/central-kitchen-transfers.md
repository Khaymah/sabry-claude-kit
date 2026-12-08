# Central kitchen and branch supply

- **Situation:** a central kitchen (مطبخ مركزي) prepares sauces, marinated chicken, dough and desserts for all branches: branches order for tomorrow before a cut-off (طلبية الفرع), the kitchen plans production from the sum, trucks deliver in the morning, a branch receives less than sent, prepared food with a short shelf life, the transfer price for branch profit, franchise branches that are separate companies.
- **Skip when:** branches buy and prep everything themselves; the stock mechanics of moving goods are all that is asked (`domains/inventory/transfers.md`); production of one batch from raw ingredients (`domains/restaurants/recipes-stock.md`, sub-recipes).
- **Decision:** branches submit requisitions to the central kitchen before a stored cut-off; at the cut-off the kitchen's production plan is the grouped sum of submitted lines, produced as `Production` movements with yield into batches with a use-by date, and delivered only through the transfer documents of `domains/inventory/transfers.md` (send, partial receive, shortage), so every gram leaves one ledger and enters another; the transfer value is the central kitchen's average cost frozen at send, and branch markups live only in management reports. A franchise or separate legal entity is a sale with an invoice, not a transfer. Cut-offs, markups, shelf lives and codes are the owner's or the accountant's when stated; the ledger path, guarded state changes and the branch scope are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One central kitchen, a few branches, transfers created by the kitchen by hand |
| Standard | Branch requisitions with cut-off, production plan, batches with use-by, partial receive and shortages, cost-based transfer value |
| Advanced | Delivery routes and schedules, temperature checks at receipt, standing orders by weekday, franchise sales |

## Rules

### Minimum — always, never cut

- The central kitchen is a branch (`Branches.Kind = 'CentralKitchen'`) with its own stock ledger; its prepared items are ingredients for the branches (`domains/restaurants/recipes-stock.md`).
- Goods move only through `Transfers`: send writes `TransferOut` at the kitchen, receive writes `TransferIn` at the branch, both through the ledger's guards (`domains/inventory/transfers.md`); never a manual increase at the branch and a manual decrease at the kitchen.
- `Requisitions (TenantId, BranchId, KitchenId, DeliveryDate, CutoffAt, Status)` and `RequisitionLines (RequisitionId, ItemId, RequestedQty, ConfirmedQty)`, unique `(TenantId, BranchId, KitchenId, DeliveryDate)`; quantities are positive integers in base units under a per-item ceiling; only items in the kitchen's catalogue.
- Branch users submit and edit only their branch's requisitions (`backend/auth/scoped-access.md`); edits after `CutoffAt` (server clock) → `409 REQUISITION_CUTOFF_PASSED`.
- A franchise branch owned by another company receives goods by a sales invoice with VAT and its own receivable, never a stock transfer; the owner's accountant confirms which branches are separate entities.

### Standard — adds

- Cut-off per branch and delivery date (default 18:00 Cairo the day before), stored as an instant on the requisition; submitting is a guarded `Draft → Submitted` with `"CutoffAt" > now()`.
- At cut-off a job locks the kitchen's plan for that delivery date and inserts `ProductionPlans (KitchenId, DeliveryDate, ItemId, PlannedQty)` from one `GROUP BY` over submitted lines, unique `(TenantId, KitchenId, DeliveryDate, ItemId)`; requisitions become `Confirmed`.
- Production writes `Production` movements: raw ingredients out, prepared item in, with the recipe's yield, into a batch with `PreparedAt` and `UseBy` from the item's shelf life (`domains/inventory/batches-expiry.md`).
- Short production: the kitchen confirms less than requested per line (`ConfirmedQty`), allocated across branches by the owner's rule (default proportional to requested, remainder to the largest requester), shown to branches before dispatch.
- One transfer per branch and delivery date from the confirmed quantities, carrying batch ids; the transfer value is frozen at send at the kitchen's moving average cost.
- Receive at the branch with counted quantities; less than sent closes the line with `Shortage` and a claim; goods rejected at receipt (temperature, damage, past use-by) are a `Rejected` quantity returned or wasted at the kitchen's cost, with a reason.
- Branch P&L may show transfers at cost + markup (basis points per item group) as a report-only line; stock values stay at cost.

### Advanced — adds

- Standing orders by weekday generate the next requisition as a `Draft` each day, which the branch edits before the cut-off; Ramadan and holiday schedules are dated rows.
- Delivery routes group branches per truck with departure times; the receiving branch sees the expected arrival.
- Temperature at loading and receipt is recorded per chilled transfer (`domains/logistics/cold-chain.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Branch edits tomorrow's requisition at 18:00:01, cut-off 18:00 | `409 REQUISITION_CUTOFF_PASSED`; the line stays as submitted |
| Three branches request 40, 30, 20 kg of marinated chicken; kitchen makes 72 kg | Confirmed 32, 24, 16 by proportion; the branches see it before dispatch |
| Kitchen sends 24 kg, branch counts 22 kg | 22 kg in at the branch; 2 kg line closed as `Shortage` with a claim; in-transit 0 |
| Tahini sauce batch with use-by tomorrow arrives at a branch | Batch kept on the branch's stock with its use-by; sold FEFO; past use-by it appears on the waste checklist |
| Raw chicken short at the kitchen during production | Production movement fails `409 OUT_OF_STOCK` for that batch; plan shows unproduced quantity; no prepared stock invented |
| Franchise branch orders 50 kg | Sales invoice from the kitchen's company with VAT; no transfer document |
| Branch user requests for another branch id | `404`; branch scope in the `WHERE` |
| Cut-off job runs twice | Unique `(TenantId, KitchenId, DeliveryDate, ItemId)` and the guarded `Submitted → Confirmed`: one plan |
| Data at 100×: 120 branches, 300 prepared items, daily | Plan is one `GROUP BY` over the day's submitted lines with index `(TenantId, KitchenId, DeliveryDate, Status)`; 120 transfers of ≤ 300 lines each created in one job, each its own transaction |
| Twice / parallel: branch submits while the cut-off job runs | The guarded submit (`"CutoffAt" > now()`) and the job's lock on the plan make the requisition either in the plan or rejected, never half |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SubmitRequisition(Ctx: TPosCtx, RequisitionId: string) {
  const [R] = await db.update(Requisitions).set({ Status: "Submitted", SubmittedBy: Ctx.UserId, SubmittedAt: sql`now()` })
    .where(and(eq(Requisitions.TenantId, Ctx.TenantId), eq(Requisitions.Id, RequisitionId), inArray(Requisitions.BranchId, Ctx.BranchIds),
      inArray(Requisitions.Status, ["Draft", "Submitted"]), gt(Requisitions.CutoffAt, sql`now()`)))
    .returning()
  if (R) return R
  const [Seen] = await db.select({ Id: Requisitions.Id }).from(Requisitions)
    .where(and(eq(Requisitions.TenantId, Ctx.TenantId), eq(Requisitions.Id, RequisitionId), inArray(Requisitions.BranchId, Ctx.BranchIds)))
  throw Seen ? new AppError("REQUISITION_CUTOFF_PASSED", 409) : new AppError("REQUISITION_NOT_FOUND", 404)
}

export async function LockProductionPlan(TenantId: string, KitchenId: string, DeliveryDate: string) {
  return db.transaction(async (Tx) => {
    await Tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`plan:${KitchenId}:${DeliveryDate}`}, 0))`)
    const Confirmed = await Tx.update(Requisitions).set({ Status: "Confirmed" })
      .where(and(eq(Requisitions.TenantId, TenantId), eq(Requisitions.KitchenId, KitchenId), eq(Requisitions.DeliveryDate, DeliveryDate),
        eq(Requisitions.Status, "Submitted"), lte(Requisitions.CutoffAt, sql`now()`)))
      .returning({ Id: Requisitions.Id })
    if (!Confirmed.length) return 0
    await Tx.execute(sql`
      INSERT INTO "ProductionPlans" ("TenantId", "KitchenId", "DeliveryDate", "ItemId", "PlannedQty")
      SELECT ${TenantId}, ${KitchenId}, ${DeliveryDate}, L."ItemId", SUM(L."RequestedQty")
      FROM "RequisitionLines" L
      WHERE L."TenantId" = ${TenantId} AND ${inArray(sql`L."RequisitionId"`, Confirmed.map((C) => C.Id))}
      GROUP BY L."ItemId"
      ON CONFLICT ("TenantId", "KitchenId", "DeliveryDate", "ItemId") DO UPDATE SET "PlannedQty" = "ProductionPlans"."PlannedQty" + EXCLUDED."PlannedQty"`)
    return Confirmed.length
  })
}
```

Only requisitions this call moved from `Submitted` to `Confirmed` are summed, so a second run adds nothing new; the job runs a minute after the cut-off and again every few minutes until production starts, so a submit that began before the cut-off and committed just after it is still added once. Line edits are guarded by the same `"CutoffAt" > now()` condition on their requisition, so nothing changes after it is planned. `Requisitions.KitchenId` is validated as a kitchen branch of the tenant when the requisition is created.

## Verify

- [ ] `[M]` Kitchen stock decreases and branch stock increases only through transfer movements, both in the ledger.
- [ ] `[M]` Editing or submitting after the cut-off returns 409.
- [ ] `[S]` Running the cut-off job twice produces one plan with the same totals.
- [ ] `[S]` A short receive closes the line with a shortage and leaves in-transit at 0.
- [ ] `[A]` A franchise branch's order produces a sales invoice, not a transfer.

## Pitfalls

- **Branches adding stock by hand when the truck arrives** → kitchen stock never decreases and totals double → transfers.
- **Plan computed from requisitions that are still editable** → production for numbers that changed → lock at the cut-off.
- **Transfer value at the selling price** → inflated stock and fake profit at the kitchen → cost frozen at send, markups in reports.

## Related

`domains/inventory/transfers.md` · `domains/restaurants/recipes-stock.md` · `domains/inventory/batches-expiry.md` · `domains/restaurants/waste-kitchen-inventory.md` · `domains/logistics/cold-chain.md` · `domains/inventory/branch-replenishment.md`
