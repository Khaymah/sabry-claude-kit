# Material requirements planning (MRP)

- **Situation:** "what do we need to make and buy for next month's orders?" ("تخطيط احتياجات المواد"), exploding sales orders and forecasts through multi-level BOMs, planned production and purchase orders, lead times in working days, minimum order quantities and pack multiples, safety stock, "MRP suggested buying something we already have on order", expedite and defer messages, firm planned orders.
- **Skip when:** nothing is manufactured and replenishment is per item from sales history (`domains/inventory/reorder-points.md`); a planner works from a stock report with no suggestions wanted.
- **Decision:** MRP is a background run per tenant and plant that reads a consistent snapshot (open demand, on-hand excluding held stock, open supply), processes items by low-level code so each item is netted once with all its demand, nets day by day over working days, sizes lots by the item's rule, offsets by lead time, explodes planned make orders into dependent demand, and writes suggestions (planned orders, exception messages, pegging) under a run id that becomes visible only when the run completes; it never creates, changes or deletes real orders, and firm or converted orders are only ever given messages. Lot rules, lead times, horizon and fences the planner sets win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Single-level BOMs, lot-for-lot, nightly run, planned orders only |
| Standard | Multi-level BOMs with low-level codes, lot sizing, working-day lead times, exception messages, pegging, conversion to real orders |
| Advanced | Forecast consumption, firm planned orders and time fences, net-change runs, several plants with transfers |

## Rules

### Minimum — always, never cut

- One run at a time per plant: `MrpRuns(Id, TenantId, BranchId, Status, InputsAsOf)` with a partial unique index on `(TenantId, BranchId) WHERE "Status" = 'Running'` and a `HeartbeatAt` the run refreshes each minute (a `Running` row silent for 10 minutes is set `Failed` before the next start); a second request → `409 MRP_RUN_IN_PROGRESS` (`backend/reliability/single-runner-leader.md`).
- The run never writes `ProductionOrders`, `PurchaseOrders` or stock; it writes `MrpPlannedOrders` and `MrpMessages` with its `RunId`. Screens read the latest `Completed` run only, so a failed run shows nothing half-done.
- Supply = on hand minus stock in `Quarantine` (`domains/manufacturing/quality-control-ncr.md`) + open purchase lines (ordered − received) + open production orders (planned − completed − scrapped) + transfers in transit. Demand = every open sales order line, forecast, and dependent demand. Reservations are not subtracted again: they are the same sales demand.
- Quantities are integers in base units; dependent demand = `ceil((QuantityPerUnit × Qty × (10,000 + ScrapBps)) ÷ 10,000)`, using the BOM version active on the planned start date.
- Every query of the run carries the tenant and plant filter; a planned order id of another tenant → `404` on view or conversion.

### Standard — adds

- Low-level code: the deepest level at which an item appears in any active BOM, computed at the start of the run; a cycle fails the run with `BOM_CYCLE` naming the items (`backend/data/hierarchies-trees.md`).
- Netting walks the planner's working days (`backend/data/working-days-holidays-calendar.md`) from today to the horizon (max 366 days); demand dated before today or on a non-working day falls on the next working day bucket that is not in the past.
- Lot sizing per item: `LotForLot` (default), `Fixed` quantity, or minimum plus multiple (MOQ raised to the next pack multiple); the result is never below the net need.
- Release date = need date minus lead time in working days (make: routing or fixed days; buy: the supplier's lead time); a release date before today is set to today with a `PastDue` / `Expedite` message, never silently in the past.
- Messages compare real supply with need: `RescheduleIn`, `RescheduleOut`, `Cancel` (supply with no demand), `PastDue`.
- Pegging: each planned order stores the top-level demands it covers (sales order line or forecast id), so the planner sees why it exists.
- Conversion turns a planned order into a `Draft` production order or a purchase requisition by a guarded `Open → Converted` update; a second conversion → `409 PLANNED_ORDER_CONVERTED`.

### Advanced — adds

- Forecast consumption per bucket: demand = max(forecast, sales orders) in the bucket, so orders that were forecast are not counted twice.
- Firm planned orders and a planning time fence: inside the fence MRP keeps quantity and date and only sends messages.
- Net-change runs re-plan only items whose demand, supply or BOM changed since the last run (tracked by a change log), with a full regenerative run weekly.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Screw used at level 1 of product A and level 3 of product B | Low-level code 3; netted once after both parents exploded |
| Need 37 kg, MOQ 50, multiple 25 | Planned 50 kg |
| Lead time 10 working days, need date in 6 working days | Release today with `Expedite`; need date unchanged |
| Sales order of 70 reserved against stock of 100 | Supply 100, demand 70; net 0, not −40 |
| Open PO of 500 due in 3 weeks, need of 500 next week | No new planned order; `RescheduleIn` message on the PO |
| Demand dated last Tuesday (past due) | Placed on today's bucket with a `PastDue` message |
| BOM cycle introduced by an edit | Run `Failed` with `BOM_CYCLE` and the items; previous completed run stays visible |
| Horizon of 2 years requested | `400 VALIDATION_FAILED`: at most 366 days |
| Planned order id of another tenant in a conversion | `404`; nothing converted |
| Data at 100× (50,000 items, 3 million BOM lines, 365 days) | Inputs loaded by a few set queries into memory maps keyed by item; netting in memory by low-level code; planned orders written in multi-row inserts of 5,000; no query per item |
| Twice / parallel: nightly schedule and a planner's manual run start together | Partial unique index lets one run; the other gets `409 MRP_RUN_IN_PROGRESS` |
| Twice / parallel: two planners convert the same planned order | Guarded update lets one through; the other gets `409 PLANNED_ORDER_CONVERTED`; one production order |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TLotRule = { Kind: "LotForLot" } | { Kind: "Fixed"; Quantity: number } | { Kind: "MinMultiple"; Min: number; Multiple: number }
type TSupply = { SupplyId: string; Day: number; Quantity: number }
type TItemInput = { OnHand: number; SafetyStock: number; LeadDays: number; Rule: TLotRule; Gross: Map<string, number>; Supply: TSupply[] }
type TPlanned = { NeedOn: string; ReleaseOn: string; Quantity: number; Expedite: boolean }

export function LotSize(Net: number, R: TLotRule) {
  if (R.Kind === "LotForLot") return Net
  if (R.Kind === "Fixed") return Math.ceil(Net / R.Quantity) * R.Quantity
  return Math.ceil(Math.max(R.Min, Net) / R.Multiple) * R.Multiple
}

export function NetItem(WorkDays: string[], P: TItemInput) {
  const Planned: TPlanned[] = []
  const Messages: { Kind: "RescheduleIn"; SupplyId: string; From: string; To: string }[] = []
  const Due = [...P.Supply].sort((A, B) => A.Day - B.Day)
  const Pulled = new Set<string>()
  let Projected = P.OnHand
  let Next = 0
  for (let I = 0; I < WorkDays.length; I++) {
    const Day = WorkDays[I]
    for (; Next < Due.length && Due[Next].Day <= I; Next++) if (!Pulled.has(Due[Next].SupplyId)) Projected += Due[Next].Quantity
    Projected -= P.Gross.get(Day) ?? 0
    for (let J = Next; Projected < P.SafetyStock && J < Due.length; J++) {
      if (Pulled.has(Due[J].SupplyId)) continue
      Pulled.add(Due[J].SupplyId)
      Projected += Due[J].Quantity
      Messages.push({ Kind: "RescheduleIn", SupplyId: Due[J].SupplyId, From: WorkDays[Due[J].Day], To: Day })
    }
    if (Projected >= P.SafetyStock) continue
    const Quantity = LotSize(P.SafetyStock - Projected, P.Rule)
    Projected += Quantity
    const Release = I - P.LeadDays
    Planned.push({ NeedOn: Day, ReleaseOn: WorkDays[Math.max(Release, 0)], Quantity, Expedite: Release < 0 })
  }
  return { Planned, Messages, Projected }
}

export function ExplodeDemand(Planned: TPlanned[], Lines: { ComponentId: string; QuantityPerUnit: number; ScrapBps: number }[], Into: Map<string, Map<string, number>>) {
  for (const P of Planned) for (const L of Lines) {
    const Need = Number((BigInt(L.QuantityPerUnit) * BigInt(P.Quantity) * BigInt(10_000 + L.ScrapBps) + 9_999n) / 10_000n)
    const Days = Into.get(L.ComponentId) ?? new Map<string, number>()
    Days.set(P.ReleaseOn, (Days.get(P.ReleaseOn) ?? 0) + Need)
    Into.set(L.ComponentId, Days)
  }
}
```

`WorkDays[0]` is today's local date and the list holds only working days, so lead-time offsetting is an index subtraction; `Supply[].Day` is the index of the open order's due day in that list (past-due supply at 0, supply past the horizon left out). A shortage is covered first by pulling in later open supply (`RescheduleIn`), and only then by a new planned order. The run sorts items by low-level code, calls `NetItem` for each, and `ExplodeDemand` adds each make item's planned orders to its components' gross requirements before those components are netted. Inputs are validated when the planner saves them (lot quantities 1–10,000,000, lead days 0–366, `ScrapBps` 0–5,000); the pure functions get unit tests for every rule. Components' demand lands on the parent's release date, which is when material must be staged.

Other stacks: commercial planners offer the same run; whatever computes it, keep the run id, the "suggestions only" rule and the snapshot of inputs.

## Verify

- [ ] `[M]` A failed run leaves the previous completed suggestions visible and no partial rows shown.
- [ ] `[M]` Reserved stock is not subtracted twice from supply.
- [ ] `[S]` An item at two BOM levels gets one set of planned orders covering both demands.
- [ ] `[S]` Lead time crossing a holiday moves the release date by working days only.
- [ ] `[A]` Forecast of 100 with orders of 70 in the same week plans 100, not 170.

## Pitfalls

- **Netting item by item in BOM order** → an item used at two levels is planned twice → low-level codes.
- **MRP writing real orders** → planners lose control and duplicates appear → suggestions plus explicit conversion.
- **Lead time in calendar days** → releases land on Fridays and holidays → working days.
- **One query per item per bucket** → a run takes hours → load once, plan in memory, write in batches.

## Related

`domains/inventory/reorder-points.md` · `domains/inventory/assembly-bom.md` · `domains/inventory/purchase-orders-receiving.md` · `domains/manufacturing/production-orders.md` · `domains/manufacturing/production-scheduling-capacity.md` · `backend/data/working-days-holidays-calendar.md` · `backend/reliability/single-runner-leader.md` · `backend/reliability/background-jobs.md`
