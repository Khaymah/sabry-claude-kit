# Multi-warehouse allocation

- **Situation:** several warehouses, branches or dark stores fulfilling online orders, "which warehouse ships this order?", split shipments, the storefront shows stock from all warehouses, nearest warehouse to the customer's governorate, a warehouse not used for online sales, "the site said available but no warehouse could ship it", re-allocating after a short pick.
- **Skip when:** one warehouse; or a fulfilment provider decides allocation and we only receive its result. Moving stock between warehouses is `domains/inventory/transfers.md`.
- **Decision:** each order line is allocated at place-order by one deterministic, versioned rule (default: the single eligible warehouse that can fill the whole order, ranked by the zone table for the delivery governorate, then by warehouse priority; otherwise each line filled greedily from the best-ranked warehouses), and the result is stored as `OrderAllocations(OrderLineId, WarehouseId, Quantity)` with a guarded reservation per warehouse in the same transaction; storefront availability is the sum of available stock over warehouses enabled for that channel minus a per-warehouse safety buffer. The owner's split policy and ranking win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Two or three warehouses, allocate whole orders by fixed priority |
| Standard | Zone-based ranking, split shipments, safety buffers, channel flags, re-allocation |
| Advanced | Tens of warehouses, cost-based ranking (shipping cost, stock age), hot SKUs, ship-from-store |

## Rules

### Minimum — always, never cut

- Allocation reads candidate stock and reserves it in the order transaction with guarded updates (`"Quantity" - "Reserved" >= $q`), never from a cached availability number (`domains/inventory/reservations.md`).
- Rows are locked and updated in `(WarehouseId, VariantId)` order, so two multi-line orders never deadlock.
- Only warehouses of the order's tenant and flagged `SellsOnline` for the channel are candidates; a warehouse id sent by the client is ignored for allocation, and a foreign one on admin routes → `404`.
- `OrderAllocations` sums per line equal the line quantity (`CHECK` via a deferred trigger or verified in the transaction); never a line half-allocated silently.
- No warehouse can cover a line under the policy → `409 OUT_OF_STOCK` for that line, nothing reserved, even if the storefront showed it as available.

### Standard — adds

- `WarehouseZones(TenantId, WarehouseId, Governorate, Rank)` decides "nearest"; ranking ties break by `Warehouse.Priority`, then by id, so the same inputs always give the same allocation.
- Split policy per tenant: `SingleOnly` (fail rather than split), `MinimiseShipments` (default: one warehouse when any can fill the whole order, else greedy by rank; a true fewest-warehouses search is Advanced), `AllowAny`; split orders get one shipment per warehouse and the shipping fee rule states whether the customer pays once (`domains/commerce/shipping.md`).
- If a guarded reservation fails at the chosen warehouse (lost race), the allocator re-reads stock for the failed lines inside the same transaction and tries the next candidate once; still failing → `409 OUT_OF_STOCK`.
- Safety buffer per warehouse and variant (`OnlineBuffer`) is subtracted from what online sales can take; in-store sales ignore it.
- Re-allocation (short pick, warehouse closed) is a new allocation version written with the same guards; the old reservation is released in the same transaction (`domains/logistics/warehouse-picking.md`).
- Storefront availability is read from a per-variant `ChannelAvailability` cache updated by the movement transaction or recomputed by a job every minute, and shown as "in stock / low / out", never as an exact promise.

### Advanced — adds

- Cost-based ranking: estimated shipping cost from the zone table plus a penalty for splitting, versioned and replayable for "why this warehouse".
- Hot SKUs: reservations bucketed per warehouse (`backend/data/concurrency.md` Advanced).
- Ship-from-store uses the branch's stock with a larger buffer and a pick SLA; an unpicked allocation after the SLA re-allocates.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Order of A × 2 and B × 1; Cairo warehouse has both, Alexandria is nearer but has only A | `MinimiseShipments`: whole order from Cairo, one shipment |
| No single warehouse has everything | Each line filled from the best-ranked warehouses in order (greedy split); under `SingleOnly` → `409 OUT_OF_STOCK` with the lines |
| Storefront shows 5 (3 + 2 in two warehouses), customer orders 5 under `SingleOnly` | `409 OUT_OF_STOCK`; the product page under `SingleOnly` shows the largest single-warehouse quantity instead |
| Reservation at the chosen warehouse fails because another order just took the stock | Next candidate tried once in the same transaction; then `409 OUT_OF_STOCK` |
| Warehouse switched off for online sales while orders are allocated to it | Existing allocations stay until picked or re-allocated by staff; new orders skip it |
| Short pick of 2 at Giza | Re-allocation version 2 reserves 2 at the next warehouse; released Giza reservation; customer notified if it splits |
| Customer or admin request carries `WarehouseId` of another tenant | Ignored for allocation; on admin routes `404` |
| Delivery governorate missing from the zone table | Falls back to warehouse priority; alert so the table gets filled |
| Data at 100× (30 warehouses, 100,000 variants, 50 orders a second) | One query per order: `StockLevels` by `(TenantId, VariantId, WarehouseId)` with `inArray` over the cart's variants; ranking in memory; storefront reads only the cache |
| Twice / parallel: two orders for the last unit held in two different warehouses | Each reservation is a guarded update; each order gets one unit if both exist, or the loser gets `409 OUT_OF_STOCK`; never both on the same unit |
| Twice / parallel: place-order retried with the same key | Idempotency returns the first order and its allocations; nothing reserved twice |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TCandidate = { WarehouseId: string; VariantId: string; Available: number; Rank: number; Priority: number }

export function ChooseWarehouses(Lines: { VariantId: string; Quantity: number }[], Stock: TCandidate[], Policy: "SingleOnly" | "MinimiseShipments") {
  const Warehouses = [...new Set(Stock.map((S) => S.WarehouseId))]
    .map((Id) => ({ Id, Rank: Stock.find((S) => S.WarehouseId === Id)!.Rank, Priority: Stock.find((S) => S.WarehouseId === Id)!.Priority }))
    .sort((A, B) => A.Rank - B.Rank || A.Priority - B.Priority || A.Id.localeCompare(B.Id))
  const Has = (W: string, V: string) => Stock.find((S) => S.WarehouseId === W && S.VariantId === V)?.Available ?? 0
  const Whole = Warehouses.find((W) => Lines.every((L) => Has(W.Id, L.VariantId) >= L.Quantity))
  if (Whole) return Lines.map((L) => ({ VariantId: L.VariantId, WarehouseId: Whole.Id, Quantity: L.Quantity }))
  if (Policy === "SingleOnly") throw new AppError("OUT_OF_STOCK", 409)
  const Result: { VariantId: string; WarehouseId: string; Quantity: number }[] = []
  for (const L of Lines) {
    let Left = L.Quantity
    for (const W of Warehouses) {
      const Take = Math.min(Left, Has(W.Id, L.VariantId))
      if (Take > 0) { Result.push({ VariantId: L.VariantId, WarehouseId: W.Id, Quantity: Take }); Left -= Take }
      if (Left === 0) break
    }
    if (Left > 0) throw new AppError("OUT_OF_STOCK", 409, { VariantId: L.VariantId })
  }
  return Result
}

export async function LoadCandidates(Tx: Tx, TenantId: string, Governorate: string, VariantIds: string[]) {
  if (VariantIds.length === 0) return []
  if (VariantIds.length > 200) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "too_big", Params: { Max: 200 } }])
  return Tx.select({ WarehouseId: StockLevels.BranchId, VariantId: StockLevels.ProductId, Available: sql<number>`${StockLevels.Quantity} - ${StockLevels.Reserved} - ${StockLevels.OnlineBuffer}`, Rank: sql<number>`COALESCE(${WarehouseZones.Rank}, 999)`, Priority: Warehouses.Priority })
    .from(StockLevels)
    .innerJoin(Warehouses, and(eq(Warehouses.Id, StockLevels.BranchId), eq(Warehouses.TenantId, TenantId), eq(Warehouses.SellsOnline, true)))
    .leftJoin(WarehouseZones, and(eq(WarehouseZones.WarehouseId, Warehouses.Id), eq(WarehouseZones.TenantId, TenantId), eq(WarehouseZones.Governorate, Governorate)))
    .where(and(eq(StockLevels.TenantId, TenantId), inArray(StockLevels.ProductId, VariantIds)))
}
```

The chosen allocations are then reserved with guarded updates sorted by `(WarehouseId, VariantId)`; a failed guard triggers one re-run of `LoadCandidates` and `ChooseWarehouses` for the failed lines. The choice is pure and unit-tested with fixed stock tables. Use maps instead of `find` for large carts.

Other stacks: same split between a pure chooser and guarded reservations; never let the chooser's reading of stock be the only check.

## Verify

- [ ] `[M]` 20 parallel orders for 10 units spread over 3 warehouses: 10 units allocated in total, no reservation above stock.
- [ ] `[M]` A warehouse without `SellsOnline` never appears in allocations.
- [ ] `[S]` Same cart and stock always produce the same allocation.
- [ ] `[S]` A short pick re-allocates and releases the old reservation in one transaction.
- [ ] `[A]` "Why this warehouse" can be replayed from the stored rule version and inputs.

## Pitfalls

- **Allocation from the storefront's cached availability** → orders accepted with no warehouse able to ship → reserve with guards.
- **Ranking ties broken by query order** → different warehouses on retry → explicit tie-breaks.
- **Locking rows in cart order** → deadlocks between multi-line orders → sort by warehouse and variant.
- **Summed availability shown under a no-split policy** → promises the policy cannot keep → show what the policy can ship.

## Related

`domains/inventory/reservations.md` · `domains/inventory/stock-ledger.md` · `domains/inventory/transfers.md` · `domains/logistics/warehouse-picking.md` · `domains/commerce/shipping.md` · `backend/data/concurrency.md`
