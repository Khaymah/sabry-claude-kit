# Bin locations

- **Situation:** shelves and bins in a warehouse ("رف A3", "مكان الصنف في المخزن"), putting received goods away, moving stock from one bin to another, the system says bin A3 has 10 and it is empty, the same item in several bins, a pick face refilled from upper racks, a bin that is full, a quarantine area, renaming or closing a bin.
- **Skip when:** a shop with no locations (stock per branch is enough, `domains/inventory/stock-ledger.md`); the picking flow itself (`domains/logistics/warehouse-picking.md` uses the bins defined here).
- **Decision:** for a branch with `UsesBins`, stock per bin is a sub-ledger under the branch ledger: `BinStock(TenantId, BranchId, BinId, VariantId, Quantity, Reserved)` changed only together with an append-only `BinMovements` row, so that the sum over bins always equals `StockLevels.Quantity` for that branch and variant; every branch movement names its bin in the same transaction, and a bin-to-bin move changes bins only, never branch quantity or value. Bin kinds, code format and capacity rules are defaults when the project has none; the sum invariant, guarded relative updates and tenant scope are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One warehouse, a location code per item, shown on pick lists |
| Standard | Several bins per item, putaway, bin-to-bin moves, receiving and quarantine bins, bin counts, nightly reconcile |
| Advanced | Capacity per bin, pick-face replenishment by min/max, putaway suggestions by zone, batch-level bins |

## Rules

### Minimum — always, never cut

- `Bins(TenantId, Id, BranchId, Code, Kind, Zone, Sequence, IsActive, IsPickable, MaxUnits)`, unique `(TenantId, BranchId, Code)`; `Kind` in `Receiving`, `Storage`, `Pick`, `Quarantine`, `Shipping`. Codes 1–20 characters `[A-Z0-9-]` (`A-03-2`), printed as Code 128 (`backend/files/barcode-qr-generation.md`).
- `BinStock` has `CHECK ("Quantity" >= 0 AND "Reserved" BETWEEN 0 AND "Quantity")`; decrements are `UPDATE … SET "Quantity" = "Quantity" - $q WHERE … AND "Quantity" - "Reserved" >= $q RETURNING` → no row → `409 BIN_STOCK_SHORT` (`backend/data/concurrency.md`).
- Every branch-level movement at a binned branch carries its bin: receipts land in the branch's default `Receiving` bin, sales and picks leave from the bin picked, counts post per bin. The `StockMovements` row and the `BinMovements` row are written in one transaction, or neither.
- A bin-to-bin move writes one `BinMovements` row (`FromBinId`, `ToBinId`, `Quantity`, `Reason = 'Move'`) and two `BinStock` changes; it writes no `StockMovements` row and touches no `ValueMinor` (value is per branch, `domains/inventory/inventory-valuation.md`).
- Every query and update filters `TenantId` and the user's branches; a bin of another branch or tenant → `404`. Quantities are integers 1–1,000,000 in base units.

### Standard — adds

- Putaway: receipt quantity moves from `Receiving` to storage bins by putaway tasks; the operator scans the bin label and the server checks it is the task's bin (or an allowed alternative) → else `422 WRONG_BIN`.
- Goods under quarantine (damaged, write-off pending, recalled) sit in `Quarantine` bins, which are never `IsPickable`; sales availability is the branch quantity minus quantities in non-pickable bins (`domains/inventory/scrap-write-offs.md`, `domains/inventory/batches-expiry.md`).
- Bin counts: a count line per `(BinId, VariantId)`; the bin variance posts as a branch `Count` movement plus the matching `BinMovements` row (`domains/inventory/stock-counts.md`). A short pick creates a count task for that bin (`domains/logistics/warehouse-picking.md`).
- Deactivating or renaming a bin with stock → `409 BIN_NOT_EMPTY`; empty it by moves first. Bin history keeps the bin id, so a rename never rewrites movements.
- Nightly reconcile per `(BranchId, VariantId)`: `SUM(BinStock.Quantity)` vs `StockLevels.Quantity` and `BinStock` vs `SUM(BinMovements)`; a difference alerts, never auto-fixes (`quality/reliability/data-integrity-reconcilers.md`).
- Moves are idempotent by a client move id (unique `(TenantId, MoveId)` on `BinMovements`).

### Advanced — adds

- `MaxUnits`: any write into a bin with a capacity first locks the `Bins` row, then checks `SUM(Quantity) + q <= MaxUnits` → `409 BIN_FULL`.
- Pick-face min/max per `(Bin, Variant)`: a job creates replenishment move tasks from storage bins (oldest batch first) when the pick face falls below min.
- Putaway suggestion: a bin already holding the item with room, else an empty bin in the item's zone by `Sequence`.
- Batch-tracked items keep `BatchId` in the `BinStock` key, so FEFO picks the bin of the earliest-expiring batch.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Receive 100 at a binned branch | Branch +100 (`Receive` movement) and `Receiving` bin +100 (`BinMovements`), one transaction |
| Move 30 from `A-03-2` (40 on hand, 15 reserved) to `B-01-1` | `409 BIN_STOCK_SHORT` (40 − 15 < 30); nothing moves |
| Move 20 between bins | Two `BinStock` changes and one `BinMovements` row; branch `Quantity` and `ValueMinor` unchanged |
| Operator scans `B-01-2` on a putaway task for `B-01-1` | `422 WRONG_BIN`; no move |
| Item only in a `Quarantine` bin | Not sellable; branch quantity shows it, available excludes it |
| Close bin `C-02-4` holding 6 units | `409 BIN_NOT_EMPTY` |
| Bin id of another branch in a move request | `404`; bins are loaded with `TenantId` and the user's branches |
| Bin code `a 3/2`, 50 characters, or Arabic letters | `400 VALIDATION_FAILED` on create |
| Data at 100× (60,000 bins, 4M bin-stock rows, 30 moves/s) | `BinStock` by primary key `(TenantId, BinId, VariantId)` plus index `(TenantId, BranchId, VariantId)` for "where is this item"; reconcile runs as one grouped query per branch |
| Twice / parallel: two operators move the same units out of one bin | Guarded decrement: one succeeds, the other gets `409 BIN_STOCK_SHORT` |
| Twice / parallel: A→B and B→A moves of the same item at once | Bin rows updated in `BinId` order in both, so no deadlock |
| Move request retried after a timeout | Unique `(TenantId, MoveId)`: the retry returns the first move; bins change once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function MoveBetweenBins(Db: Db, Ctx: Ctx, M: { MoveId: string; BranchId: string; VariantId: string; FromBinId: string; ToBinId: string; Quantity: number }) {
  if (!IsUuid(M.MoveId) || !Number.isSafeInteger(M.Quantity) || M.Quantity <= 0 || M.Quantity > 1_000_000 || M.FromBinId === M.ToBinId) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Quantity", Code: "invalid" }])
  if (!Ctx.BranchIds.includes(M.BranchId)) throw new AppError("BRANCH_NOT_FOUND", 404)
  return Db.transaction(async (Tx) => {
    const Valid = await Tx.select({ Id: Bins.Id }).from(Bins)
      .where(and(eq(Bins.TenantId, Ctx.TenantId), eq(Bins.BranchId, M.BranchId), eq(Bins.IsActive, true), inArray(Bins.Id, [M.FromBinId, M.ToBinId])))
    if (Valid.length !== 2) throw new AppError("BIN_NOT_FOUND", 404)
    const Fresh = await Tx.insert(BinMovements).values({ TenantId: Ctx.TenantId, MoveId: M.MoveId, BranchId: M.BranchId, VariantId: M.VariantId,
      FromBinId: M.FromBinId, ToBinId: M.ToBinId, Quantity: M.Quantity, Reason: "Move", CreatedBy: Ctx.UserId }).onConflictDoNothing().returning({ Id: BinMovements.Id })
    if (Fresh.length === 0) return { Replayed: true }
    const Steps = [{ BinId: M.FromBinId, Delta: -M.Quantity }, { BinId: M.ToBinId, Delta: M.Quantity }].sort((A, B) => A.BinId.localeCompare(B.BinId))
    for (const S of Steps) {
      if (S.Delta < 0) {
        const Out = await Tx.update(BinStock).set({ Quantity: sql`${BinStock.Quantity} - ${M.Quantity}` })
          .where(and(eq(BinStock.TenantId, Ctx.TenantId), eq(BinStock.BinId, S.BinId), eq(BinStock.VariantId, M.VariantId),
            sql`${BinStock.Quantity} - ${BinStock.Reserved} >= ${M.Quantity}`)).returning({ Quantity: BinStock.Quantity })
        if (Out.length === 0) throw new AppError("BIN_STOCK_SHORT", 409)
      } else {
        await Tx.insert(BinStock).values({ TenantId: Ctx.TenantId, BranchId: M.BranchId, BinId: S.BinId, VariantId: M.VariantId, Quantity: M.Quantity })
          .onConflictDoUpdate({ target: [BinStock.TenantId, BinStock.BinId, BinStock.VariantId], set: { Quantity: sql`${BinStock.Quantity} + ${M.Quantity}` } })
      }
    }
    return { Replayed: false }
  })
}
```

The two bin rows are written in `BinId` order whatever the direction, so opposite moves cannot deadlock. The movement insert comes first: a retry hits the unique `(TenantId, MoveId)` and changes nothing; a short source rolls the insert back. Capacity (`MaxUnits`) is the Advanced check and is omitted here. Every other writer of `BinStock` (picks, putaway, counts) sorts its rows by `BinId` the same way.

Other stacks: Odoo sub-locations and ERPNext "warehouse" trees model bins as child locations with their own stock; that also works, but keep valuation at the branch so a bin move never posts to the ledger.

## Verify

- [ ] `[M]` After a mixed concurrent test, `SUM(BinStock.Quantity)` equals `StockLevels.Quantity` for every branch and variant.
- [ ] `[M]` A bin move writes no `StockMovements` row and changes no `ValueMinor`.
- [ ] `[S]` Moving more than the bin's unreserved quantity is 409; a retried move changes bins once.
- [ ] `[S]` Stock in a quarantine bin is not sellable.
- [ ] `[A]` A full bin refuses a putaway with `409 BIN_FULL`.

## Pitfalls

- **Bin quantity as a free field next to branch stock** → the two drift within a week → sub-ledger with movements and a nightly reconcile.
- **Bin moves written as branch `TransferOut`/`TransferIn`** → the ledger and valuation see fake transfers → bin movements only.
- **Receipts that skip the bin** → goods "disappear" from bin views while the branch shows them → default receiving bin.
- **Deleting a bin with stock** → units vanish from every bin view → `409 BIN_NOT_EMPTY`.

## Related

`domains/logistics/warehouse-picking.md` · `domains/inventory/stock-ledger.md` · `domains/inventory/stock-counts.md` · `domains/inventory/batches-expiry.md` · `backend/files/barcode-qr-generation.md` · `backend/data/concurrency.md` · `quality/reliability/data-integrity-reconcilers.md`
