# Warehouse picking

- **Situation:** pick lists for orders, pickers scanning barcodes, picked less than ordered (short pick), wrong item scanned, bin locations, wave or batch picking, packing station, "the system says it is in bin A3 but it is empty".
- **Skip when:** the stock is held by a fulfilment provider that picks and reports back; or a small shop where the seller packs from the shelf with no locations.
- **Decision:** a pick task is per order line and bin with an expected quantity; every scan is validated on the server against the task's SKU and bin and moves stock by a ledger movement in the same transaction; a short pick is recorded as a short quantity with a reason that triggers a bin count and a re-allocation, never a silent edit of the order.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One warehouse, pick list per order, scan to confirm SKU |
| Standard | Bin locations, short picks, wrong-scan handling, pack verification, one picker per task |
| Advanced | Waves and batch picking across orders, pick path ordering, cycle counts triggered by exceptions |

## Rules

### Minimum — always, never cut

- Stock changes go through the stock ledger (`domains/inventory/stock-ledger.md`); picking moves quantity from `Reserved` on the bin to `Picked`, it never writes an absolute quantity.
- A scan is checked on the server: barcode → SKU (several barcodes per SKU allowed, unique per tenant); a SKU not on the task is `422 WRONG_ITEM` (default code; keep the project's) and changes nothing.
- Picked quantity per task is raised by a conditional update: `UPDATE … SET "PickedQty" = "PickedQty" + $n WHERE "Id" = $t AND "TenantId" = $tenant AND "PickedQty" + $n <= "ExpectedQty"`; no row → `409 OVER_PICK`.
- Quantities are integers in the SKU's base unit; a case barcode maps to its pack size (e.g. 12) on the server. Edge bounds: barcode 1–64 printable chars, `ScanId` a UUID, short quantity 0 to the task's expected quantity.
- Every query and UPDATE carries `TenantId` and the picker's warehouse; a task claimed by another picker or in another warehouse → 404.

### Standard — adds

- `PickTasks(Id, OrderLineId, SkuId, BinId, ExpectedQty, PickedQty, ShortQty, Status, PickerId)`; an order is ready to pack when every task is `Done` or `Short` with an approved outcome.
- Claiming a task is a guarded update `SET "PickerId" = $me, "Status" = 'InProgress' WHERE "PickerId" IS NULL AND "Status" = 'Open'`; two pickers never work the same task.
- Scans carry a client scan id (unique per task), so a re-sent scan after a network drop is counted once.
- Short pick: the picker enters what was found and a reason (`BinEmpty`, `Damaged`, `NotFound`); the task becomes `Short` with `ShortQty`, the missing quantity is released from the bin's reservation and a cycle count task for that bin is created in the same transaction.
- After a short pick, the system tries another bin with available stock and adds a new task; if none, the line goes to the order's exception flow (partial ship, backorder, or cancel the line) chosen by staff or by the owner's rule.
- Pack verification: at packing, every item is scanned again against the order; a mismatch blocks the label (`domains/logistics/carrier-labels.md`).
- Every exception (wrong scan, short, override) is logged with picker and time for the supervisor's report.

### Advanced — adds

- Waves group orders by cut-off time and carrier; batch picking assigns one picker many orders' tasks for the same SKUs, then a put-wall splits them, scanning each item to its order slot.
- Pick path sorts tasks by bin sequence (zone, aisle, shelf), stored as an integer on the bin.
- A bin with two short picks in a day is locked for picking until counted (`domains/inventory/stock-counts.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Picker scans a SKU from a neighbouring bin that matches the task's SKU | Accepted only if the bin is scanned too or the SKU is in that bin with available stock; the movement comes from the actual bin |
| Scan of a barcode not in the catalog | `422 UNKNOWN_BARCODE`; nothing moves; logged for master-data cleanup |
| Case barcode (12 units) for a task expecting 5 | `409 OVER_PICK`; picker must open the case and scan units |
| Bin shows 10 in the system, picker finds 3 for a task of 5 | Task `Short` with 3 picked and 2 short; bin count task created; 2 units re-allocated from another bin if available |
| Short pick on the last unit of a line that the customer already paid for | Line goes to the exception queue; no automatic refund until staff choose partial ship or cancel the line |
| Order cancelled while being picked | Open tasks cancelled; picked units go to a return-to-stock task, never straight back to the bin count without a scan |
| Expired or recalled batch in the bin | Not offered for picking (`domains/inventory/batches-expiry.md`); FEFO chooses the bin |
| Picker sends a `TaskId` claimed by another picker or from another tenant | `404 TASK_NOT_FOUND`; nothing moves |
| Data at 100×: 100k tasks per day, 50 scans/s | Picker's queue reads 50 at a time by partial index `(TenantId, WarehouseId, BinSequence) WHERE "Status" = 'Open'`; one scan is a barcode lookup on unique `(TenantId, Code)`, one task update by primary key and one stock level row |
| Twice / parallel: two pickers scan the last unit for two orders in the same bin | Each task holds its own reservation; the stock movement is a guarded decrement on `Reserved`, so only reserved units can be picked |
| Twice / parallel: the scanner re-sends the same scan after a timeout | Unique client scan id; second scan returns the task's current state, `PickedQty` unchanged |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RecordScan(TenantId: string, PickerId: string, TaskId: string, Barcode: string, ScanId: string) {
  return db.transaction(async (Tx) => {
    const [Code] = await Tx.select().from(Barcodes).where(and(eq(Barcodes.TenantId, TenantId), eq(Barcodes.Code, Barcode)))
    if (!Code) throw new AppError("UNKNOWN_BARCODE", 422)
    const [Task] = await Tx.select().from(PickTasks)
      .where(and(eq(PickTasks.Id, TaskId), eq(PickTasks.TenantId, TenantId), eq(PickTasks.PickerId, PickerId), eq(PickTasks.Status, "InProgress")))
    if (!Task) throw new AppError("TASK_NOT_FOUND", 404)
    if (Code.SkuId !== Task.SkuId) throw new AppError("WRONG_ITEM", 422, { Expected: Task.SkuId })
    const [Scan] = await Tx.insert(PickScans).values({ TenantId, TaskId, ScanId, Quantity: Code.PackSize }).onConflictDoNothing().returning()
    if (!Scan) return Task
    const [Updated] = await Tx.update(PickTasks)
      .set({ PickedQty: sql`${PickTasks.PickedQty} + ${Code.PackSize}` })
      .where(and(eq(PickTasks.Id, TaskId), eq(PickTasks.TenantId, TenantId), sql`${PickTasks.PickedQty} + ${Code.PackSize} <= ${PickTasks.ExpectedQty}`))
      .returning()
    if (!Updated) throw new AppError("OVER_PICK", 409)
    await MoveStock(Tx, { TenantId, BinId: Task.BinId, SkuId: Task.SkuId, Quantity: Code.PackSize, From: "Reserved", To: "Picked", ReferenceType: "PickTask", ReferenceId: TaskId })
    return Updated
  })
}
```

`OVER_PICK` throws, which rolls back the scan row, so the same scan id can be retried after the picker corrects it.

Other stacks: same order: barcode lookup, task guard, unique scan, conditional increment, ledger movement.

## Verify

- [ ] `[M]` Scanning a wrong SKU changes no quantity anywhere.
- [ ] `[M]` `PickedQty` never exceeds `ExpectedQty` under 20 parallel scans.
- [ ] `[S]` A short pick creates a count task for the bin and releases the short quantity from the reservation.
- [ ] `[S]` Re-sending a scan id leaves `PickedQty` unchanged.
- [ ] `[A]` A bin with two short picks in a day is excluded from new tasks until counted.

## Pitfalls

- **Trusting the scanner's "OK" beep** → wrong items shipped → server-side SKU check.
- **Setting bin quantity to what the picker found** → hides the variance and breaks the ledger → short pick + count task.
- **Pick tasks per order, not per line and bin** → one short line blocks the whole order with no detail → per line and bin.

## Related

`domains/inventory/stock-ledger.md` · `domains/inventory/reservations.md` · `domains/inventory/stock-counts.md` · `domains/inventory/batches-expiry.md` · `domains/logistics/carrier-labels.md` · `backend/data/concurrency.md`
