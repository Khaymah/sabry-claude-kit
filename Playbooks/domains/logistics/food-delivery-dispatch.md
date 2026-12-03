# Food delivery dispatch

- **Situation:** restaurant orders delivered by our riders (own fleet or a food platform), when to send the rider, "the rider waited 25 minutes at the restaurant", "the food got cold", prep time estimates, the kitchen's "ready" button, batching two orders from one restaurant, iftar rush in Ramadan, rider pays the restaurant in cash, customer unreachable with hot food, cancellation after cooking started, "الطيار وصل والاكل مش جاهز".
- **Skip when:** orders come from an aggregator that sends its own riders (`integrations/delivery-aggregators-talabat.md`); parcels planned ahead in routes (`domains/logistics/route-optimisation.md`); passenger trips (`domains/logistics/ride-hailing-dispatch.md`).
- **Decision:** dispatch is timed against the kitchen, not the order time: each food delivery gets a `PredictedReadyAt` (restaurant prep history plus the prep time chosen at accept, corrected by the "ready" tap) and a job offers it so the rider's ETA to the restaurant lands at ready time; batching is allowed only for orders from the same pickup whose ready times are within a few minutes, with the same temperature class, and whose detour keeps the first customer inside the promise; the delivery uses the existing statuses, assignment and cash ledgers. Times, limits and codes are defaults when the project has none; the status machine of `domains/logistics/tracking-status.md`, guarded assignment and the tenant and restaurant scope stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One restaurant or a few branches with their own riders; rider sent when the kitchen taps ready |
| Standard | Many restaurants, predicted ready times, timed offers, wait-time tracking, batching of two, cancellation rules |
| Advanced | Platform scale: prep-time models per restaurant and hour, busy-mode throttling, iftar planning, rider incentives at peaks |

## Rules

### Minimum — always, never cut

- One `Deliveries` row per food order (`RestaurantId`, `OrderId`), statuses only from tracking-status: `Assigned → PickedUp → OutForDelivery → Arrived → Delivered | Failed`; the kitchen side (accepted, preparing, ready) lives on the order (`domains/commerce/order-state-machine.md`, `domains/restaurants/kitchen-tickets.md`), never as delivery statuses.
- Assignment and offers use `domains/logistics/delivery-assignment.md` (guarded update, offers with expiry); a rider holds at most the batch limit of open food deliveries (capacity check, default 2).
- `PickedUp` needs the restaurant's handover (rider scans the order QR or the restaurant taps "handed over"), so a rider cannot mark food picked up from the street.
- Restaurant staff see only their branch's orders and the assigned rider's first name and ETA (`backend/auth/scoped-access.md`); another restaurant's order id → `404`. The customer's phone goes through masking; the restaurant never gets it.
- Perishable food gets `MaxAttempts = 1` (`domains/logistics/delivery-attempts-rescheduling.md`): no next-day re-attempt for hot food.

### Standard — adds

- `PredictedReadyAt` = accept time + the prep minutes the restaurant chose (or its median for that hour of week when it chose none); the "ready" tap sets `ReadyAt` and replaces the prediction; a prediction already in the past with no tap moves forward by 2-minute steps, never stays in the past.
- `DispatchAt = PredictedReadyAt − RiderEtaToRestaurant − 2 min`, recomputed when the prediction changes; a job (`backend/reliability/background-jobs.md`) wakes at `DispatchAt` and starts offers to riders ranked by ETA, as in ride-hailing (one offer at a time, 30 s).
- Wait time is measured, not guessed: rider's geofenced arrival at the restaurant (`ArrivedAtPickupAt`) to `PickedUp`; restaurants with long waits get their prep estimate raised; riders may be paid wait time by policy (`domains/logistics/driver-cash-wallets.md` earnings).
- No rider accepted by `ReadyAt + 8 min`: escalation (wider radius, peak bonus, dispatcher alert); food not picked up by `ReadyAt + 25 min` asks the restaurant and the customer whether to remake or cancel; nothing waits silently.
- Batching: same restaurant or pickups within 300 m, both ready within 5 min of each other, same temperature class (never ice cream with hot food), at most 2 orders, and the first customer's extra time ≤ 8 min with both still before `PromisedBy`; otherwise each goes alone.
- Cash-paid restaurants: the rider pays at pickup (`PaidToMerchant`) and collects at the door (`Collected`), both in the cash ledger of `domains/logistics/driver-cash-wallets.md`; a rider whose declared float is below the restaurant amount is not offered the order.
- Customer unreachable: the rider calls through the app twice and waits 10 min at the door; then `Failed` with `CustomerNotAnswering`; since `MaxAttempts = 1`, the rider's disposition tap (food never gets a hub scan) closes it in tracking-status's terminal `ReturnedToHub` with `FoodDisposition` (`Disposed`, `ReturnedToRestaurant`) on the delivery; screens and reports label it "Not delivered", never "returned to hub".
- Cancellation money by stage, as policy rows: before the restaurant accepts — free; after accept, before pickup — customer pays the food per policy and the restaurant is paid; after pickup — no refund unless our fault. Refunds follow `domains/commerce/returns.md` and the gateway flow.

### Advanced — adds

- Busy mode: a restaurant with more open orders than its capacity gets longer predictions or is paused for new orders, so riders do not queue at the counter.
- Iftar: the iftar time per city per day is a dated table entered by the owner (not computed in code); orders for "at iftar" use slot capacity (`domains/logistics/delivery-time-slots.md`) and are dispatched to arrive in the 15 minutes before it; rider supply is planned from last year's same day.
- Prep-time model per restaurant, hour of week and basket size, retrained weekly; its error (predicted vs `ReadyAt`) is a KPI.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Rider arrives at 13:10, food handed over at 13:32 | Wait 22 min recorded; the restaurant's prep estimate for that hour rises; wait pay per policy; delivery promise re-checked and the customer told |
| Kitchen taps "ready" 12 minutes earlier than predicted | `DispatchAt` recomputed to now; offers start at once; the food waits less than it would have |
| Ready for 9 minutes, no rider accepted | Escalation fires at `ReadyAt + 8 min`: wider radius, bonus, dispatcher alert |
| Second order of a planned batch is 7 minutes behind the first | Batch broken; the first leaves alone; the second gets its own dispatch |
| Ice cream and a hot meal from neighbouring restaurants, same street | Not batched (different temperature classes) |
| Customer not answering at the door | Two masked calls and 10 min wait logged; `Failed`, then the disposition tap sets `ReturnedToHub` with `FoodDisposition`, shown as "Not delivered"; no second attempt |
| Customer cancels after the restaurant started cooking | Charged per the stage policy; the restaurant is paid; the rider offer is withdrawn if not picked up |
| Restaurant user opens an order of another branch or another tenant | `404 ORDER_NOT_FOUND` from the scoped, tenant-filtered lookup |
| Rider paid the restaurant 300.00 cash, the customer cancels after pickup | The cash entry stays; the rider is reimbursed as an earnings credit by policy, never by editing the entry |
| Data at 100×: iftar peak, 30k orders in 40 minutes in one city | Dispatch jobs keyed by delivery and scheduled at `DispatchAt`; candidate search on the location index with `LIMIT 10`; one conditional update per offer; restaurant busy mode throttles intake |
| Twice / parallel: the restaurant taps "ready" twice, or the dispatch job fires twice | `ReadyAt` set by a guarded update `WHERE "ReadyAt" IS NULL`; the dispatch job's offer is guarded on the delivery being unassigned, so the second run does nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TFoodJob = { DeliveryId: string; PickupLat: number; PickupLng: number; ReadyAt: Date; TempClass: "Hot" | "Cold" | "Frozen"; PromisedBy: Date; DirectDropMin: number }
type TBatchRules = { MaxReadyGapMin: number; MaxPickupGapM: number; MaxExtraMin: number }

const Minutes = (A: Date, B: Date) => Math.abs(A.getTime() - B.getTime()) / 60_000

export function DispatchAt(PredictedReadyAt: Date, RiderEtaMin: number, BufferMin = 2) {
  return new Date(PredictedReadyAt.getTime() - (RiderEtaMin + BufferMin) * 60_000)
}

export function CanBatch(A: TFoodJob, B: TFoodJob, PickupGapM: number, SecondDropExtraMin: number, R: TBatchRules, Now: Date) {
  if (A.TempClass !== B.TempClass) return { Ok: false, Reason: "TempClass" }
  if (PickupGapM > R.MaxPickupGapM) return { Ok: false, Reason: "PickupTooFar" }
  if (Minutes(A.ReadyAt, B.ReadyAt) > R.MaxReadyGapMin) return { Ok: false, Reason: "ReadyGap" }
  if (SecondDropExtraMin > R.MaxExtraMin) return { Ok: false, Reason: "Detour" }
  const Leave = new Date(Math.max(A.ReadyAt.getTime(), B.ReadyAt.getTime(), Now.getTime()))
  const FirstAt = new Date(Leave.getTime() + A.DirectDropMin * 60_000)
  const SecondAt = new Date(FirstAt.getTime() + SecondDropExtraMin * 60_000)
  if (FirstAt > A.PromisedBy || SecondAt > B.PromisedBy) return { Ok: false, Reason: "Promise" }
  return { Ok: true, Reason: null }
}
```

Pure functions fed by the routing ETAs (`domains/maps/geocoding-distance.md`), tested with the rows above; the dispatcher calls `CanBatch` for the candidate pair and then assigns both deliveries through the guarded assignment in one transaction. Typechecked with TypeScript 5.9.

Other stacks: the same pure decisions; the scheduling is any job queue with a run-at time.

## Verify

- [ ] `[M]` A rider cannot set `PickedUp` without the restaurant handover scan or tap.
- [ ] `[M]` A restaurant user gets 404 for another branch's order.
- [ ] `[S]` Changing `ReadyAt` moves the scheduled dispatch; a second "ready" tap changes nothing.
- [ ] `[S]` `CanBatch` refuses a hot and a frozen order, and a pair whose second order is 7 minutes behind.
- [ ] `[A]` In busy mode new orders get longer predictions or are refused, and waits at that restaurant drop.

## Pitfalls

- **Sending the rider when the order is placed** → riders queue at counters while other food waits → dispatch at ready minus ETA.
- **Batching by distance only** → cold fries and melted ice cream → ready gap, temperature class and promise checks.
- **Kitchen states as delivery statuses** → rank guard and reports break → kitchen states on the order.
- **Re-attempting hot food tomorrow** → refunds and complaints → `MaxAttempts = 1` and a recorded disposition.

## Related

`domains/logistics/delivery-assignment.md` · `domains/logistics/tracking-status.md` · `domains/logistics/driver-cash-wallets.md` · `domains/logistics/delivery-time-slots.md` · `domains/restaurants/kitchen-tickets.md` · `domains/commerce/order-state-machine.md` · `integrations/delivery-aggregators-talabat.md` · `domains/maps/geocoding-distance.md`
