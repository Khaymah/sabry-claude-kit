# Purchase orders, receiving and supplier returns

- **Situation:** ordering goods from suppliers ("امر شراء"), approving the PO, receiving a delivery at the warehouse ("استلام بضاعة", "اذن استلام"), partial deliveries, the supplier sent more or less than ordered, wrong item, cost per unit on receipt, returning goods to the supplier ("مرتجع مشتريات"), "the delivery was received twice".
- **Skip when:** an ERP owns purchasing and we only read stock; the supplier bill, approval and payment are `domains/accounting/accounts-payable.md` (it matches bills to what this file records).
- **Decision:** a PO is a document whose lines hold ordered quantity and unit cost snapshot; each delivery is its own goods receipt (GRN) whose lines raise the PO line's `ReceivedQuantity` by a guarded relative update (never above ordered × tolerance) and write `Receive` movements referencing the GRN line, all in one transaction; a supplier return is a separate document capped per PO line at received minus already returned, valued out as `domains/inventory/inventory-valuation.md` says (receipt cost under FIFO, current average plus a price variance under average). Statuses, tolerance and codes the owner or project already uses win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One warehouse, receive the PO in full or in parts, stock and cost updated |
| Standard | Approval, over/under tolerance, several warehouses, supplier returns, link to supplier bills |
| Advanced | Purchase units vs stock units, landed costs, foreign-currency POs, ASN imports, barcode receiving |

## Rules

### Minimum — always, never cut

- PO status changes are guarded updates (`Draft → Approved → Sent → PartiallyReceived → Received`, plus `Closed`, `Cancelled`); receiving is allowed only in `Sent` or `PartiallyReceived` → else `409 PO_NOT_RECEIVABLE` (`backend/workflows/state-machines.md`).
- Receiving a line: `UPDATE "PurchaseOrderLines" SET "ReceivedQuantity" = "ReceivedQuantity" + $q WHERE "TenantId" = $t AND "Id" = $l AND "ReceivedQuantity" - "RejectedQuantity" + $q <= "OrderedQuantity" * (10000 + "OverReceiptBps") / 10000 RETURNING`; no row → `409 OVER_RECEIPT` with the remaining quantity. `RejectedQuantity` stays `0` without inspection; with it, units rejected at inspection can be resent on the same line (`domains/inventory/receiving-quality-inspection.md`).
- The stock movement is `Reason = 'Receive'`, `ReferenceType = 'GoodsReceiptLine'`, `ReferenceId` = the GRN line id, in the same transaction (`domains/inventory/stock-ledger.md`); two partial receipts are two movements.
- Quantities validated at the edge: integers > 0 and ≤ 1,000,000 per line, at most 1,000 lines per GRN, no repeated line id → else `400 VALIDATION_FAILED` with each failing line in `Details` (`backend/api/error-format.md`).
- Supplier, PO and warehouse are loaded through the tenant filter and the user's allowed warehouses; any foreign id → `404`.
- Posting a GRN takes an `Idempotency-Key` (or the client's GRN id); the same key returns the first GRN (`backend/reliability/idempotency.md`).

### Standard — adds

- Columns other playbooks rely on: `PurchaseOrders(…, SupplierId, Currency, TotalMinor, BaseTotalMinor, RequisitionerIds uuid[], Version)` (`domains/procurement/approval-limits.md`); `PurchaseOrderLines(…, OrderedQuantity, ReceivedQuantity, RejectedQuantity, AcceptedQuantity, ReturnedQuantity, BilledQuantity, UnitCostMinor, OverReceiptBps)`, where `AcceptedQuantity` rises with a receipt without inspection or with the inspection decision and `BilledQuantity` is consumed by `domains/procurement/three-way-match.md`.
- The GRN line stores `UnitCostMinor` copied from the PO line (or the price entered on receipt, if the owner allows it) and feeds valuation (`domains/inventory/inventory-valuation.md`).
- Items not on the PO are a separate "unplanned receipt" by a permitted role, never silently added to a PO line.
- PO edits after `Sent` create a revision; a line cannot go below its `ReceivedQuantity` → `409 PO_LINE_BELOW_RECEIVED`.
- When every line is received (or closed short by a buyer with a reason), the PO moves to `Received`/`Closed` in the same transaction as the last GRN.
- Supplier returns are `domains/inventory/supplier-returns.md`: the cap is taken per receipt line (`GoodsReceiptLines.ReturnedQuantity`) at approval, the goods are held until dispatch, and the dispatch moves stock and value; the debit note or supplier credit goes to accounts payable.
- Batch-tracked and serialised items capture batch/expiry or serials on the GRN line (`domains/inventory/batches-expiry.md`, `domains/inventory/serial-numbers-warranty.md`): one `GoodsReceiptLines` row per batch with its `BatchId`, so a returned or recalled batch traces to one line. `GoodsReceipts` carries `SupplierId` and `WarehouseId` (the branch), so both are one join from any receipt line.

### Advanced — adds

- PO lines carry a purchase unit and `UnitsPerPurchaseUnit` (carton of 24); the GRN converts to stock units on the server.
- Foreign-currency POs convert cost at the rate on the receipt date from the rates table (`domains/accounting/multi-currency.md`).
- Landed costs (freight, customs) allocated to GRN lines by value or weight as a separate document, before or after the bill.

## Edge cases

| Case | Expected behaviour |
|---|---|
| PO line 100, delivered 60 then 40 | Two GRNs, two `Receive` movements; PO `PartiallyReceived` then `Received` |
| Delivered 105 with tolerance 200 bps (2%) | Ordered 100, nothing received yet: max 102 → `409 OVER_RECEIPT` with the remaining 102; the receiver enters 102 and rejects 3 at the door |
| Same GRN posted twice (double tap, retry after timeout) | Same idempotency key returns the first GRN; stock rises once |
| Two receivers post GRNs for the same PO line at once | Guarded relative updates: the sum never passes the tolerance; the late one gets `409 OVER_RECEIPT` and its transaction rolls back |
| Receiving against a `Cancelled` or `Draft` PO | `409 PO_NOT_RECEIVABLE` |
| Return 30 of a line where 20 were received | `409 RETURN_EXCEEDS_RECEIVED` (`domains/inventory/supplier-returns.md`) |
| PO id, supplier id or warehouse id of another tenant or a warehouse the user cannot access | `404`, no existence leak |
| Quantity `0`, `-5`, `2.5` cartons, 5,000 lines | `400 VALIDATION_FAILED` at the edge (`Details` per line, cap 1,000 lines) |
| Data at 100× (PO of 10,000 lines, 2M GRN lines a year) | GRN lines applied with one `UPDATE … FROM (VALUES …)` locked in line-id order plus one batched movement insert; PO screens page lines by `(PurchaseOrderId, Id)` |
| Twice / parallel: buyer cancels the PO while a receiver posts a GRN | Both are guarded status updates on the PO row: one wins; the loser gets `409 PO_NOT_RECEIVABLE` or `409 PO_NOT_CANCELLABLE` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PostReceipt(Ctx: { TenantId: string; UserId: string; WarehouseIds: string[] }, Input: { PurchaseOrderId: string; WarehouseId: string; GrnId: string; Lines: { LineId: string; Quantity: number }[] }) {
  if (Input.Lines.length === 0 || Input.Lines.length > 1_000 || new Set(Input.Lines.map((L) => L.LineId)).size !== Input.Lines.length
    || Input.Lines.some((L) => !IsUuid(L.LineId) || !Number.isSafeInteger(L.Quantity) || L.Quantity <= 0 || L.Quantity > 1_000_000)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "invalid", Params: { MaxLines: 1_000, MaxQuantity: 1_000_000 } }])
  if (!Ctx.WarehouseIds.includes(Input.WarehouseId)) throw new AppError("WAREHOUSE_NOT_FOUND", 404)
  return db.transaction(async (Tx) => {
    const [Po] = await Tx.select({ Id: PurchaseOrders.Id, SupplierId: PurchaseOrders.SupplierId, Status: PurchaseOrders.Status }).from(PurchaseOrders)
      .where(and(eq(PurchaseOrders.TenantId, Ctx.TenantId), eq(PurchaseOrders.Id, Input.PurchaseOrderId))).for("update")
    if (!Po) throw new AppError("PO_NOT_FOUND", 404)
    if (Po.Status !== "Sent" && Po.Status !== "PartiallyReceived") throw new AppError("PO_NOT_RECEIVABLE", 409)
    const Sorted = [...Input.Lines].sort((A, B) => A.LineId.localeCompare(B.LineId))
    const Values = sql.join(Sorted.map((L) => sql`(${L.LineId}::uuid, ${L.Quantity}::int)`), sql`, `)
    const Updated = await Tx.execute<{ Id: string; VariantId: string; UnitCostMinor: string; Quantity: number }>(sql`
      UPDATE "PurchaseOrderLines" AS L SET "ReceivedQuantity" = L."ReceivedQuantity" + V."Quantity"
      FROM (VALUES ${Values}) AS V("Id", "Quantity")
      WHERE L."Id" = V."Id" AND L."TenantId" = ${Ctx.TenantId} AND L."PurchaseOrderId" = ${Po.Id}
        AND L."ReceivedQuantity" - L."RejectedQuantity" + V."Quantity" <= L."OrderedQuantity" * (10000 + L."OverReceiptBps") / 10000
      RETURNING L."Id", L."VariantId", L."UnitCostMinor", V."Quantity"`)
    if (Updated.length !== Sorted.length) throw new AppError("OVER_RECEIPT", 409, { LineIds: Sorted.map((L) => L.LineId).filter((Id) => !Updated.some((U) => U.Id === Id)) })
    await Tx.insert(GoodsReceipts).values({ Id: Input.GrnId, TenantId: Ctx.TenantId, PurchaseOrderId: Po.Id, SupplierId: Po.SupplierId, WarehouseId: Input.WarehouseId, CreatedBy: Ctx.UserId })
    const GrnLines = await Tx.insert(GoodsReceiptLines).values(Updated.map((U) => ({
      TenantId: Ctx.TenantId, GoodsReceiptId: Input.GrnId, PurchaseOrderLineId: U.Id, VariantId: U.VariantId, Quantity: U.Quantity,
      UnitCostMinor: BigInt(U.UnitCostMinor), TotalCostMinor: BigInt(U.UnitCostMinor) * BigInt(U.Quantity),
    }))).returning({ Id: GoodsReceiptLines.Id, VariantId: GoodsReceiptLines.VariantId, Quantity: GoodsReceiptLines.Quantity, TotalCostMinor: GoodsReceiptLines.TotalCostMinor })
    await Tx.insert(StockMovements).values(GrnLines.map((G) => ({
      TenantId: Ctx.TenantId, BranchId: Input.WarehouseId, ProductId: G.VariantId, Delta: G.Quantity, Reason: "Receive",
      ReferenceType: "GoodsReceiptLine", ReferenceId: G.Id, TotalCostMinor: G.TotalCostMinor, CreatedBy: Ctx.UserId,
    })))
    const ByVariant = new Map<string, { Quantity: number; ValueMinor: bigint }>()
    for (const G of GrnLines) {
      const Cur = ByVariant.get(G.VariantId) ?? { Quantity: 0, ValueMinor: 0n }
      ByVariant.set(G.VariantId, { Quantity: Cur.Quantity + G.Quantity, ValueMinor: Cur.ValueMinor + G.TotalCostMinor })
    }
    await Tx.insert(StockLevels)
      .values([...ByVariant].sort(([A], [B]) => A.localeCompare(B)).map(([VariantId, V]) => ({ TenantId: Ctx.TenantId, BranchId: Input.WarehouseId, ProductId: VariantId, Quantity: V.Quantity, ValueMinor: V.ValueMinor })))
      .onConflictDoUpdate({
        target: [StockLevels.TenantId, StockLevels.BranchId, StockLevels.ProductId],
        set: { Quantity: sql`${StockLevels.Quantity} + excluded."Quantity"`, ValueMinor: sql`${StockLevels.ValueMinor} + excluded."ValueMinor"` },
      })
    await RefreshPoStatus(Tx, Ctx.TenantId, Po.Id)
  })
}
```

The PO row lock serialises receipts against cancellation; the guarded `UPDATE` still enforces the tolerance. A line id of another PO matches no row and is reported as `OVER_RECEIPT`; return `404` instead if the project prefers, by checking membership first. `GrnId` is the client-generated id, so a retry hits the primary key and the idempotency layer returns the first result. Lines, movements and the stock/value upsert are three multi-row statements whatever the GRN size; quantities are summed per variant first, because one `ON CONFLICT DO UPDATE` cannot touch the same row twice. Value is added at receipt cost, as `ReceiveAtCost` in `inventory-valuation.md` does for one line.

Other stacks: same pattern; the guard must be in the `UPDATE`, not a prior `SELECT`.

## Verify

- [ ] `[M]` Two parallel GRNs of 60 on a line of 100 (tolerance 0): one succeeds, `ReceivedQuantity` 60.
- [ ] `[M]` A retried GRN adds no second movement.
- [ ] `[S]` Returning more than received returns 409; stock unchanged.
- [ ] `[S]` A warehouse outside the user's list returns 404.
- [ ] `[A]` A carton of 24 received as 1 purchase unit adds 24 stock units at cost ÷ 24 with the remainder rule.

## Pitfalls

- **Receive by editing `ReceivedQuantity` to a typed total** → lost receipts under concurrency → relative guarded increment.
- **One movement per PO line, keyed by the PO** → the second partial receipt is swallowed as a duplicate → key by GRN line.
- **Supplier return without the received cap** → returns more than was ever bought → the `ReturnedQuantity` guard of `domains/inventory/supplier-returns.md`.
- **Cost taken from today's product cost** → wrong valuation → cost from the PO line snapshot.

## Related

`domains/inventory/stock-ledger.md` · `domains/accounting/accounts-payable.md` · `domains/inventory/inventory-valuation.md` · `backend/workflows/state-machines.md` · `backend/reliability/idempotency.md` · `domains/logistics/reverse-logistics.md`
