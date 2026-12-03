# Van stock and spare parts

- **Situation:** technicians carry spare parts in their vans (عربية الفني / عهدة قطع الغيار): parts used at the customer's site, the app offline in a basement, "the system says the van has zero but I used one", refilling vans from the branch store, unused parts returned, faulty parts brought back for the manufacturer, weekly van counts, shortages charged to the technician's custody, serial-numbered parts like compressors.
- **Skip when:** technicians collect parts from the store for each job and return leftovers the same day (a plain issue and return on the branch location in `domains/inventory/stock-ledger.md`); workshop jobs (`domains/automotive/workshop-job-cards.md`).
- **Decision:** each van is a stock location in the ledger of `domains/inventory/stock-ledger.md`; a part used on a work order is a `WorkOrderParts` row whose id is the client's operation id, written in the same transaction as one `Consumption` movement from the technician's assigned van, so offline retries count once; van rows allow negative quantity (`AllowNegative`) because the part is already in the customer's machine, and every negative van row is flagged for the next count instead of blocking the job. Replenishment is a transfer, faulty parts go to a quarantine location, count variances are adjustments approved by a manager. Names and policies are defaults when the project has none; the ledger, the operation key, technician scoping and the tenant filter stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Parts recorded on the work order and deducted from the branch store |
| Standard | Van locations, offline consumption, replenishment transfers, returns and van counts |
| Advanced | Min/max per van, serial-numbered parts, defective-part returns for claims, custody deductions |

## Rules

### Minimum — always, never cut

- Every quantity change is a `StockMovements` row plus the relative `StockLevels` update in one transaction (`domains/inventory/stock-ledger.md`); `Reason` is `Consumption` for use on a job, `TransferOut`/`TransferIn` for refills, `Return` for parts brought back, `Count` and `Adjustment` for counts.
- The van comes from the technician's current van assignment in the session, never from the request; another technician's van or another tenant's product → `404`.
- A part is consumed only against a visit assigned to that technician and not `Cancelled`; otherwise `404 VISIT_NOT_FOUND`.
- The client generates the operation id (UUID) once per tap; it is the `WorkOrderParts.Id` and the movement's `ReferenceId`, so a retry or offline re-sync is a no-op; the same id with a different product or quantity → `409 MOVEMENT_CONFLICT`.
- Quantity is an integer 1–1,000 in the product's stock unit (metres of pipe and kilograms of refrigerant stored in the smallest unit), else `400 VALIDATION_FAILED`.

### Standard — adds

- Van rows carry `AllowNegative = true` (the stock-ledger rule `CHECK ("Quantity" >= 0 OR "AllowNegative")`); warehouse rows keep it false, so a consumption from the wrong location still fails. A van row that goes negative raises a discrepancy flag for the next count; the job is never blocked at the customer's door.
- Parts used are priced from the price list on the work order's date and covered by contract or warranty rules (`domains/field-service/service-contracts-amc.md`, `domains/field-service/warranty-claims.md`); the price is snapshotted on the line.
- Refill: a transfer from the branch store to the van (`domains/inventory/transfers.md`); stock is in transit until the technician confirms receipt in the app.
- Unused parts from a cancelled or changed job go back by a `Return` movement to the van, or to the store with a transfer.
- A replaced faulty part under warranty is tracked as a `DefectiveReturns` row (work order, part, serial, due date) and moved into a quarantine location when handed in; the claim needs it (`domains/field-service/warranty-claims.md`).
- Van count: weekly blind count by the technician, checked by the storekeeper; differences are `Count` movements; a shortage beyond the tolerance needs a manager's approval before any custody charge.

### Advanced — adds

- Min/max per van and product; a nightly job proposes refill transfers for vans below min.
- Serial-numbered parts move their `SerialUnits` row with the movement (`domains/inventory/serial-numbers-warranty.md`).
- Custody shortages charged to the technician become payroll deductions within the legal cap, a dated `LabourRules` row (`domains/hr/penalties-deductions.md`); the cap and the procedure are confirmed with the owner's labour lawyer.
- A technician leaving or changing van triggers a full count and handover before final settlement (`domains/hr/end-of-service.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| App offline in a basement, syncs the same consumption 3 times | One `WorkOrderParts` row, one movement, van quantity down once |
| System shows 0 capacitors in the van, the technician used one | Van row goes to −1, consumption recorded, discrepancy flagged for the count |
| Technician posts a consumption from the branch warehouse id | Ignored: the location is his van from the session |
| Same operation id sent with quantity 2 after quantity 1 | `409 MOVEMENT_CONFLICT`; nothing changes |
| Operation id already used by another tenant's record | `409 MOVEMENT_CONFLICT`; nothing from the other tenant is returned |
| Quantity `0`, `1.5` or `5000` | `400 VALIDATION_FAILED` |
| Job cancelled after a part was logged but not fitted | `Return` movement to the van referencing the line; the line is marked returned |
| Faulty compressor replaced under warranty, not handed in after 14 days | `DefectiveReturns` row overdue: flagged to the storekeeper, claim marked at risk |
| Weekly count finds 3 filters missing, tolerance 1 | `Count` movement of −3; custody charge waits for manager approval |
| Data at 100×: 500 vans, 2,000 products, 20k consumptions a day | Each consumption touches one `StockLevels` primary key; van stock screens read one location; movement history is keyset-paginated on `(TenantId, BranchId, ProductId, CreatedAt)` |
| Twice / parallel: two technicians share a van on the same shift and use the last unit | Both consumptions are recorded (van may go to −1) and flagged; nothing is lost |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ConsumePart(TenantId: string, Tech: { Id: string; VanLocationId: string }, Input: { OperationId: string; VisitId: string; ProductId: string; Quantity: number }) {
  if (!Number.isInteger(Input.Quantity) || Input.Quantity < 1 || Input.Quantity > 1_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Quantity", Code: "out_of_range" }])
  return db.transaction(async (Tx) => {
    const [Visit] = await Tx.select({ WorkOrderId: WorkOrderVisits.WorkOrderId }).from(WorkOrderVisits)
      .where(and(eq(WorkOrderVisits.TenantId, TenantId), eq(WorkOrderVisits.Id, Input.VisitId), eq(WorkOrderVisits.TechnicianId, Tech.Id), ne(WorkOrderVisits.Status, "Cancelled")))
    if (!Visit) throw new AppError("VISIT_NOT_FOUND", 404)
    const [Line] = await Tx.insert(WorkOrderParts).values({
      Id: Input.OperationId, TenantId, WorkOrderId: Visit.WorkOrderId, VisitId: Input.VisitId, ProductId: Input.ProductId,
      Quantity: Input.Quantity, LocationId: Tech.VanLocationId, TechnicianId: Tech.Id,
    }).onConflictDoNothing().returning()
    if (!Line) {
      const [Old] = await Tx.select().from(WorkOrderParts).where(and(eq(WorkOrderParts.TenantId, TenantId), eq(WorkOrderParts.Id, Input.OperationId)))
      if (!Old || Old.ProductId !== Input.ProductId || Old.Quantity !== Input.Quantity || Old.VisitId !== Input.VisitId) throw new AppError("MOVEMENT_CONFLICT", 409)
      return { Line: Old, Repeated: true }
    }
    await Tx.insert(StockMovements).values({
      TenantId, BranchId: Tech.VanLocationId, ProductId: Input.ProductId, Delta: -Input.Quantity, Reason: "Consumption",
      ReferenceType: "WorkOrderPart", ReferenceId: Line.Id, UserId: Tech.Id,
    })
    const [Level] = await Tx.execute<{ Quantity: string }>(sql`
      INSERT INTO "StockLevels" ("TenantId", "BranchId", "ProductId", "Quantity", "AllowNegative")
      VALUES (${TenantId}, ${Tech.VanLocationId}, ${Input.ProductId}, ${-Input.Quantity}, true)
      ON CONFLICT ("TenantId", "BranchId", "ProductId") DO UPDATE SET "Quantity" = "StockLevels"."Quantity" - ${Input.Quantity}
      RETURNING "Quantity"`)
    if (Number(Level.Quantity) < 0) await Enqueue(Tx, TenantId, "Stock.VanDiscrepancy", { LocationId: Tech.VanLocationId, ProductId: Input.ProductId })
    return { Line, Repeated: false }
  })
}
```

The product id is checked against the tenant's catalogue at the edge before this runs. A van row created by the upsert is born with `AllowNegative = true`; a location whose row has it false fails the `CHECK` (SQLSTATE `23514`), which the handler maps to `409 OUT_OF_STOCK`. `Enqueue` is the Outbox helper of `backend/reliability/background-jobs.md`; the job keys the flag per location and product so repeats collapse. Typechecked against drizzle-orm 0.45 (`tsc --strict`) and run against PostgreSQL 16: three syncs of one operation id gave one movement; a consumption on an empty van left −1; a reused id with another quantity gave `MOVEMENT_CONFLICT`.

Other stacks: the same ledger and client operation id; mobile queues follow `mobile/offline-sync.md`.

## Verify

- [ ] `[M]` The same operation id synced 5 times in parallel: one line, one movement.
- [ ] `[M]` A technician cannot consume from another technician's van or visit (`404`).
- [ ] `[S]` `SUM("Delta")` per van and product equals `StockLevels.Quantity` after a day of mixed offline syncs.
- [ ] `[S]` A negative van row appears on the next count sheet with its flag.
- [ ] `[A]` A custody shortage is deducted only after approval and within the configured cap.

## Pitfalls

- **Refusing consumption when the van shows zero** → technician leaves the customer without a fix or logs it on paper → allow negative on vans, flag it.
- **Server-generated line ids for offline actions** → every re-sync adds a part → client operation id.
- **Van id from the app's request** → technicians deduct from the warehouse or a colleague → van from the session.
- **Faulty parts thrown away** → manufacturer rejects the claim → defective return rows with due dates.

## Related

`domains/inventory/stock-ledger.md` · `domains/inventory/transfers.md` · `domains/inventory/stock-counts.md` · `domains/field-service/warranty-claims.md` · `domains/field-service/service-contracts-amc.md` · `mobile/offline-sync.md`
