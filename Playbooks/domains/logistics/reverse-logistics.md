# Reverse logistics

- **Situation:** picking up returns from the customer, failed-delivery parcels coming back to the hub, inspection at the warehouse, grading (resellable, refurbish, damaged), restock or write-off, return to the vendor, "the return arrived but stock didn't change".
- **Skip when:** the return policy, refundable amount and return window are the question: `domains/commerce/returns.md` owns those. This file is only the physical flow after a return is approved or a delivery fails.
- **Decision:** each returning item is a tracked `ReturnItems` unit that moves `PickupScheduled → PickedUp → AtHub → Inspected → Disposed` through guarded updates, and stock or money changes only at inspection, by the disposition recorded there (restock, refurbish, return to vendor, write-off), once per unit.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Customer drops off or the driver brings returns back; staff inspect and restock or write off |
| Standard | Scheduled pickups with our drivers or a carrier, per-unit inspection and grading, failed-delivery returns to hub |
| Advanced | Refurbish flow, return to vendor or supplier with credit, disposal approval and photo evidence, liquidation lots |

## Rules

### Minimum — always, never cut

- Nothing returns to sellable stock before a person inspects it at the hub; restock only at inspection, never on pickup or approval. When `domains/commerce/returns.md` restocks on its `Received` step, inspection at the hub *is* that step: one guarded update records the condition and the grade and writes one stock movement; never restock in both places.
- Disposition is one of a fixed list: `Restock`, `Refurbish`, `ReturnToVendor`, `WriteOff`, plus `Quarantine`, which the system sets on a serial or content mismatch; each writes its stock movement with that reason in the same transaction (`domains/inventory/stock-ledger.md`).
- Setting the disposition is a guarded update `WHERE "Status" = 'AtHub'`, so a replay or two inspectors cannot restock the same unit twice.
- The refund decision follows `domains/commerce/returns.md`; inspection only records the condition and evidence the refund rule reads.

### Standard — adds

- Return pickup is a delivery in reverse: assigned with `domains/logistics/delivery-assignment.md`, tracked with `domains/logistics/tracking-status.md`; the driver scans or photographs each item at pickup and records the count.
- Items the customer did not hand over (count lower than requested) are marked `NotCollected` at pickup; the return request is updated, not the refund guessed.
- Failed deliveries (`ReturnedToHub`) create return items from the shipment lines; their stock was never sold, so disposition `Restock` reverses the pick, not a customer return.
- Inspection captures grade (`A` resellable, `B` open box, `C` damaged), photos for anything not grade `A`, serial or IMEI match against what was shipped, and the inspector.
- Serial or IMEI mismatch (customer returned a different unit) blocks the refund and opens a case (`domains/marketplace/disputes.md` or the support queue).
- Write-offs above a value threshold need a second approver (`backend/auth/rbac.md`); the cost goes to a write-off ledger with the reason.
- Items wait at the hub with an age; a daily report lists units `AtHub` longer than N days (default 3).

### Advanced — adds

- Refurbish: unit moves to a `Refurbish` location, comes back with a new grade and is sold as a separate SKU or condition variant.
- Return to vendor: units grouped into an RTV shipment; the vendor's credit note is matched to the units; unmatched after N days alerts purchasing.
- Liquidation lots: graded `C` units sold in bulk; each unit leaves stock once, referencing the lot.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer requested 3 units back, driver collects 2 | Pickup records 2; third unit `NotCollected`; return amount recalculated from units actually received |
| Box arrives with a different product inside | Inspection records mismatch with photos; no restock, no refund until the case is resolved |
| Phone returned with a different IMEI than shipped | Refund blocked; case opened; unit held in quarantine location |
| Two inspectors open the same unit on two stations | First guarded disposition wins; the second gets `409 ALREADY_INSPECTED` (default code; keep the project's) |
| Failed delivery returned to hub after the order was cancelled | `Restock` reverses the pick movement; no refund flow (nothing was paid or the payment is voided by the order flow) |
| Unit graded `A` but its batch expired meanwhile | Not restocked to sellable; moves to expired stock per `domains/inventory/batches-expiry.md` |
| Pickup attempt fails twice (customer absent) | Return request stays `Approved`; after the max attempts it is cancelled per the returns policy and the customer notified |
| Return arrives at a different hub than expected | Accepted at any hub; stock goes to the receiving hub's location; the expected hub's pending record closes |
| Inspector of hub A, or another tenant's user, posts a disposition for an item at hub B | No row matches (`TenantId` and `HubId` scope in the `WHERE`): `409 ALREADY_INSPECTED` with nothing written; `GET` of that item → 404 |
| Data at 100×: 50k returning units per day (≈18M a year) | Units indexed by `(TenantId, HubId, Status, ArrivedAt)`; inspection touches one unit and one stock level; the aging report reads `Status = 'AtHub' AND ArrivedAt < $cutoff` as keyset pages of 100 |
| Twice / parallel: the inspection "Restock" request is sent twice | The second fails the `AtHub` guard and gets `409 ALREADY_INSPECTED` with the recorded disposition; stock raised once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function DisposeReturnItem(Ctx: TCtx, ItemId: string, Input: TInspection) {
  RequirePermission(Ctx, "Returns.Inspect")
  if (Input.PhotoIds.length > 10 || (Input.Reason?.length ?? 0) > 500) throw new AppError("INVALID_INPUT", 400)
  return db.transaction(async (Tx) => {
    const [Item] = await Tx.update(ReturnItems)
      .set({ Status: "Inspected", Grade: Input.Grade, Disposition: Input.Disposition, InspectedBy: Ctx.UserId, ScannedSerial: Input.ScannedSerial })
      .where(and(eq(ReturnItems.Id, ItemId), eq(ReturnItems.TenantId, Ctx.TenantId), inArray(ReturnItems.HubId, Ctx.HubIds), eq(ReturnItems.Status, "AtHub")))
      .returning()
    if (!Item) throw new AppError("ALREADY_INSPECTED", 409)
    if (Input.Grade !== "A" && !Input.PhotoIds.length) throw new AppError("PHOTOS_REQUIRED", 422)
    if (Item.ShippedSerial !== null && Item.ShippedSerial !== Input.ScannedSerial) {
      await Tx.update(ReturnItems).set({ Disposition: "Quarantine", SerialMatches: false }).where(and(eq(ReturnItems.Id, Item.Id), eq(ReturnItems.TenantId, Ctx.TenantId)))
      await Tx.insert(Cases).values({ TenantId: Ctx.TenantId, Kind: "SerialMismatch", ReferenceId: Item.Id })
      return Item
    }
    if (Input.Disposition === "WriteOff") {
      await Tx.insert(WriteOffs).values({ TenantId: Ctx.TenantId, ReturnItemId: Item.Id, SkuId: Item.SkuId, CostMinor: Item.UnitCostMinor, Reason: Input.Reason, Status: "PendingApproval" })
    } else {
      const Location = Input.Disposition === "Restock" ? Item.HubSellableLocationId : Item.HubHoldLocationId
      await MoveStock(Tx, { TenantId: Ctx.TenantId, LocationId: Location, SkuId: Item.SkuId, Delta: 1, Reason: Input.Disposition, ReferenceType: "ReturnItem", ReferenceId: Item.Id })
    }
    await Tx.insert(Outbox).values({ TenantId: Ctx.TenantId, AggregateId: Item.Id, Topic: "ReturnItemInspected", Payload: { ReturnItemId: Item.Id, Grade: Input.Grade } })
    return Item
  })
}
```

The status guard runs first, so a replay never reaches the stock movement. The serial match is computed on the server from what was shipped; the client sends only the scanned value. An inspector outside the item's hub matches no row. The outbox event lets the returns flow decide the refund from the recorded grade.

Other stacks: one guarded status update, then the movement, in one transaction.

## Verify

- [ ] `[M]` A returned unit does not appear in sellable stock before inspection.
- [ ] `[M]` Replaying a restock request raises stock once.
- [ ] `[S]` A serial mismatch quarantines the unit and blocks the refund.
- [ ] `[S]` A failed delivery returned to hub restocks without creating a refund.
- [ ] `[A]` A write-off above the threshold waits for a second approver.

## Pitfalls

- **Restock on pickup scan** → stock sold that is still in a van, or broken → inspect first.
- **One status for the whole return** → partial pickups and mixed grades are lost → per-unit rows.
- **Skipping serial checks** → swapped or fake items refunded → match against what was shipped.

## Related

`domains/commerce/returns.md` · `domains/inventory/stock-ledger.md` · `domains/inventory/batches-expiry.md` · `domains/logistics/delivery-assignment.md` · `domains/logistics/tracking-status.md` · `backend/auth/rbac.md`
