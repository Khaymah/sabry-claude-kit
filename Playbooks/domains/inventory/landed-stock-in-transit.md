# Import goods in transit

- **Situation:** imported goods on the sea or at the port ("بضاعة في الطريق", "بضاعة بالجمرك", "الشحنة لسه في الميناء"), a container shipped against a PO, goods we already own (title passed at shipment) but have not received, partial arrival of a multi-container shipment, 980 received of 1,000 on the packing list, the goods bill booked before the goods arrive, month-end "how much stock do we own that is not in the warehouse?", expected arrival dates for planning.
- **Skip when:** allocating freight, customs and clearance to items: `domains/accounting/landed-cost.md` owns the shipment clearing account and the allocation; goods moving between our own branches: `domains/inventory/transfers.md`; local suppliers delivering straight to the warehouse (`domains/inventory/purchase-orders-receiving.md`).
- **Decision:** an import shipment (`Shipments`, the same row `domains/accounting/landed-cost.md` uses for its clearing account) has lines taken from the supplier's commercial invoice or packing list, each raising its PO line's `ShippedQuantity` by a guarded update; goods in transit are those shipment lines' shipped minus received minus closed-short quantities and live outside `StockLevels` (the ledger holds only goods in our locations); receiving against a shipment line is a guarded relative update capped at its remaining quantity that writes `Receive` movements at the line's functional cost and moves that cost from the shipment clearing account to inventory in the same transaction. When title passes is a per-shipment field set by the accountant, never derived in code. Statuses and codes are defaults when the project has none; no stock movement before physical receipt, caps in SQL and cost taken from the booked goods bill are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few imports a year, one container each, received in full |
| Standard | Several containers per shipment, partial arrival, shortage claims, in-transit report with title, ETA for planning |
| Advanced | Many open shipments, forwarder status feeds, in-transit in available-to-promise, insurance claims workflow |

## Rules

### Minimum — always, never cut

- No `StockMovements` row and no `StockLevels` change before the goods are physically received into one of our locations; "in transit" is a report over shipment lines, not a stock bucket.
- Shipment lines are capped against the PO line: `UPDATE "PurchaseOrderLines" SET "ShippedQuantity" = "ShippedQuantity" + $q WHERE "TenantId" = $t AND "Id" = $l AND "ShippedQuantity" + $q <= "OrderedQuantity" * (10000 + "OverReceiptBps") / 10000 RETURNING` → no row → `409 OVER_SHIPMENT`.
- Receiving against a shipment line: `"ReceivedQuantity" + "ShortQuantity" + $q <= "ShippedQuantity"` in the `UPDATE`'s `WHERE` → else `409 RECEIVE_EXCEEDS_SHIPPED`; the movement is `Reason = 'Receive'`, `ReferenceType = 'ShipmentReceipt'`, `ReferenceId` = the receipt id (`domains/inventory/stock-ledger.md`).
- The receipt's cost is the shipment line's `UnitCostMinor` in functional currency as booked with the goods bill (rate of the bill date, `domains/accounting/multi-currency.md`; the PO cost at the receipt date's rate when the bill is not booked yet), never re-converted later; later exchange differences belong to payables revaluation (`domains/accounting/fx-revaluation.md`), not to inventory.
- Quantities are integers 1–10,000,000 base units (`backend/data/units-of-measure.md` for cartons and pallets); at most 2,000 lines per shipment; every id is tenant-scoped and another tenant's shipment → `404`.

### Standard — adds

- `Shipments` statuses: `Booked → Shipped → AtPort → Cleared → PartiallyReceived → Received → Closed`, plus `Cancelled` before `Shipped`; each a guarded update (`backend/workflows/state-machines.md`). Receiving is allowed from `Cleared` (or `AtPort` when the owner receives before clearance is booked).
- `TitlePassesOn` (`Shipment`, `Arrival`, `Receipt`) is chosen per shipment by the accountant from the contract and Incoterm; the in-transit report shows owned and not-owned goods separately, valued at the goods bill.
- Receipt posting: debit `Inventory`, credit the shipment's clearing account with `UnitCostMinor × q` through `PostDocument` (`SourceType = 'ShipmentReceipt'`, `Purpose = 'Receive'`), so after full receipt the goods part of the clearing balance is zero and only landed charges remain for `domains/accounting/landed-cost.md` to allocate.
- Short or damaged on arrival: the receiver closes the rest of a line short with a reason (`Short`, `DamagedInTransit`); `ShortQuantity` stops it counting as in transit, and its booked value stays in clearing until a claim document moves it to a claim receivable (supplier, carrier or insurer) or to expense, by an approved entry. The shipment cannot close while clearing is not zero (`409 SHIPMENT_CLEARING_NOT_ZERO`).
- ETA per shipment (date in `Africa/Cairo`) feeds reorder netting as in transit (`domains/inventory/reorder-points.md`); a passed ETA with no arrival alerts the buyer.
- A goods bill not yet booked when the goods arrive: the shipment line carries the PO cost converted at the receipt date's rate, the receipt credits clearing with that, and the bill's later difference is handled like any supplier bill difference: units on hand to `ValueMinor`, units sold to cost of sales (`domains/inventory/inventory-valuation.md`).

### Advanced — adds

- Forwarder or carrier status updates arrive by verified webhook (`security/incoming-webhook-verification.md`) and move the status forward only.
- Owned in-transit quantity with a firm ETA can be promised to customers as pre-orders (`domains/commerce/pre-orders-backorders.md`), never as on-hand stock.

## Edge cases

| Case | Expected behaviour |
|---|---|
| PO 1,000, two containers of 600 and 400, first arrives | Receive 600 against container 1's line; 400 still in transit; shipment `PartiallyReceived` |
| Packing list 1,000, counted 980 at the warehouse | Receive 980, close 20 short with `Short`; their value stays in clearing until a claim or expense entry |
| Receive 610 against a line of 600 | `409 RECEIVE_EXCEEDS_SHIPPED`; nothing written |
| Supplier ships 1,050 on a PO of 1,000 with 2% tolerance, nothing shipped yet | Limit 1,020 → `409 OVER_SHIPMENT` with the remaining 1,020; the line is entered as 1,020 or the buyer revises the PO first |
| Goods bill in USD booked at 48.50; received when the rate is 50.10 | Inventory at the 48.50-based functional cost; clearing nets to zero for the goods; the rate difference sits in payables |
| Month end with a shipment `Shipped`, title on shipment | In-transit report lists it as owned at the bill value; stock reports do not include it |
| Shipment id of another tenant, or a line of another shipment in the receipt | `404`; the line update filters `TenantId` and `ShipmentId` |
| Data at 100× (400 open shipments, 2,000 lines each) | In-transit report reads partial index `ShipmentLines (TenantId, ShipmentId) WHERE "ShippedQuantity" > "ReceivedQuantity" + "ShortQuantity"` and aggregates in one `GROUP BY`; receipts apply all lines with one `UPDATE … FROM (VALUES …)` sorted by line id |
| Twice / parallel: two receivers receive the same container | Guarded relative updates: the sum never exceeds shipped; the late one gets `409 RECEIVE_EXCEEDS_SHIPPED` |
| Twice / parallel: receipt request retried after a timeout | Client receipt id is the `ShipmentReceipts` primary key; the retry returns the first receipt; stock rises once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ReceiveShipmentLine(Db: Db, Ctx: Ctx, R: { ReceiptId: string; ShipmentId: string; LineId: string; BranchId: string; Quantity: number; Date: string }) {
  if (!Number.isSafeInteger(R.Quantity) || R.Quantity <= 0 || R.Quantity > 10_000_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Quantity", Code: "out_of_range" }])
  if (!Ctx.BranchIds.includes(R.BranchId)) throw new AppError("BRANCH_NOT_FOUND", 404)
  return Db.transaction(async (Tx) => {
    const Fresh = await Tx.insert(ShipmentReceipts).values({ Id: R.ReceiptId, TenantId: Ctx.TenantId, ShipmentId: R.ShipmentId, BranchId: R.BranchId, CreatedBy: Ctx.UserId })
      .onConflictDoNothing().returning({ Id: ShipmentReceipts.Id })
    if (Fresh.length === 0) return { Replayed: true }
    const [Ship] = await Tx.select({ Status: Shipments.Status, ClearingAccountId: Shipments.ClearingAccountId }).from(Shipments)
      .where(and(eq(Shipments.TenantId, Ctx.TenantId), eq(Shipments.Id, R.ShipmentId))).for("update")
    if (!Ship) throw new AppError("SHIPMENT_NOT_FOUND", 404)
    if (!["AtPort", "Cleared", "PartiallyReceived"].includes(Ship.Status)) throw new AppError("INVALID_STATE", 409)
    const [Line] = await Tx.update(ShipmentLines).set({ ReceivedQuantity: sql`${ShipmentLines.ReceivedQuantity} + ${R.Quantity}` })
      .where(and(eq(ShipmentLines.TenantId, Ctx.TenantId), eq(ShipmentLines.ShipmentId, R.ShipmentId), eq(ShipmentLines.Id, R.LineId),
        sql`${ShipmentLines.ReceivedQuantity} + ${ShipmentLines.ShortQuantity} + ${R.Quantity} <= ${ShipmentLines.ShippedQuantity}`))
      .returning({ VariantId: ShipmentLines.VariantId, UnitCostMinor: ShipmentLines.UnitCostMinor })
    if (!Line) throw new AppError("RECEIVE_EXCEEDS_SHIPPED", 409)
    const Cost = Line.UnitCostMinor * BigInt(R.Quantity)
    await ReceiveAtCost(Tx, { TenantId: Ctx.TenantId, BranchId: R.BranchId, VariantId: Line.VariantId, Quantity: R.Quantity, TotalCostMinor: Cost,
      Reason: "Receive", ReferenceType: "ShipmentReceipt", ReferenceId: R.ReceiptId, UserId: Ctx.UserId })
    await PostDocument(Tx, Ctx.TenantId, { Type: "ShipmentReceipt", Id: R.ReceiptId, Purpose: "Receive", Date: R.Date }, [
      { AccountId: (await MappedAccounts(Tx, Ctx.TenantId, ["Inventory"])).Inventory, DebitMinor: Cost, CreditMinor: 0n },
      { AccountId: Ship.ClearingAccountId, DebitMinor: 0n, CreditMinor: Cost },
    ])
    await RefreshShipmentStatus(Tx, Ctx.TenantId, R.ShipmentId)
    return { Replayed: false, CostMinor: String(Cost) }
  })
}
```

One line per call keeps the example short; a container receipt applies all its lines with one `UPDATE … FROM (VALUES …)` as `purchase-orders-receiving.md` shows, then one batched movement insert and one entry. The shipment row lock serialises receipts against cancellation and status changes; drop `AtPort` from the allowed list unless the owner receives before clearance is booked. `UnitCostMinor` is the functional cost per base unit booked with the goods bill (`bigint`); `R.Date` is the Cairo business date. A zero-cost line would post an empty entry, so lines with `UnitCostMinor = 0` skip `PostDocument` in the full version. In the batched version key each movement by its receipt line (`ReferenceType = 'ShipmentReceiptLine'`): two shipment lines of one variant in one receipt would otherwise collide on the movement's unique key.

Other stacks: ERPNext and Odoo model in-transit as a transit warehouse with its own stock; that works when the accountant wants owned in-transit goods valued in stock, but keep it out of every sellable or reorder availability figure.

## Verify

- [ ] `[M]` Shipping goods changes no `StockLevels`; receiving them does, once.
- [ ] `[M]` Receiving more than shipped on a line is 409, also with two parallel receivers.
- [ ] `[S]` After full receipt, the shipment clearing balance equals only its landed charges.
- [ ] `[S]` The in-transit report equals shipped − received − short per open line, split by title.
- [ ] `[S]` A receipt after an exchange-rate change uses the booked functional cost.
- [ ] `[A]` A passed ETA with no arrival creates an alert for the buyer.

## Pitfalls

- **In-transit goods received into a real branch row on shipment** → the till and reorder see stock that is at sea → report over shipment lines.
- **Receipt valued at today's exchange rate** → clearing never reaches zero and inventory carries FX noise → the booked functional cost.
- **Short-landed units left "in transit" forever** → phantom stock in planning → close short with a reason and a claim.
- **Title decided by code from the Incoterm** → wrong ownership at year end → accountant's field per shipment.

## Related

`domains/accounting/landed-cost.md` · `domains/inventory/purchase-orders-receiving.md` · `domains/inventory/inventory-valuation.md` · `domains/accounting/multi-currency.md` · `domains/accounting/fx-revaluation.md` · `domains/inventory/reorder-points.md` · `domains/accounting/general-ledger.md` · `domains/inventory/stock-ledger.md`
