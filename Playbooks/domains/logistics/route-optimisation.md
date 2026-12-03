# Route optimisation

- **Situation:** "optimise the drivers' routes", ordering a driver's stops, splitting the day's parcels between drivers, time windows, van capacity, multi-drop routes from a hub, VRP solver choice (VROOM, OSRM, Google Route Optimization, OR-Tools), "the route sends him across the Ring Road twice", ETAs for customers, re-planning mid-day, "توزيع خط سير المناديب".
- **Skip when:** each driver carries one job at a time (ride-hailing, most food delivery): matching, not routing (`domains/logistics/ride-hailing-dispatch.md`, `domains/logistics/food-delivery-dispatch.md`); or a dispatcher with under ~20 stops a day orders them by hand.
- **Decision:** never write a solver: a background job sends a frozen snapshot of the day's stops, drivers and constraints (ids and coordinates only) to an established solver (default VROOM on a self-hosted OSRM Egypt extract; Google Route Optimization when live traffic is worth its cost), stores the answer as a `Draft` plan of `Routes` and ordered `RouteStops`, and publishing turns the whole draft into assignments in one transaction of guarded updates, so stops taken or cancelled meanwhile are dropped, never double-assigned. Solver, limits and codes are defaults when the project has none; the assignment invariants of `domains/logistics/delivery-assignment.md`, the tenant filter and no personal data to the solver stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One hub, a few drivers; the solver orders each driver's already-assigned stops |
| Standard | The solver splits stops between drivers with capacities, time windows, shift ends and cash limits; draft, edit, publish |
| Advanced | Several hubs, pickup-and-delivery pairs, traffic-aware durations, mid-day re-planning, planned vs actual analysis |

## Rules

### Minimum — always, never cut

- The solver runs in a job (`backend/reliability/background-jobs.md`) with a timeout (default 60 s) and its HTTP calls follow `backend/reliability/outbound-calls.md`; no request waits on it and no transaction is open while it runs.
- The snapshot query filters `TenantId` and the hub, selects only ids, coordinates, windows, sizes and cash due, and caps the stop count (default 300 per solve; above it, split by zone first).
- Nothing personal leaves for an external solver: no names, phones or address text; coordinates are personal data, so the provider needs a data processing agreement (`security/personal-data.md`).
- Distances and durations come from road routing (`domains/maps/geocoding-distance.md`), never straight lines; a stop with no route (pin in the desert, wrong side of a closed road) goes to the unassigned list with reason `Unroutable`.
- The solver's output is a proposal: publishing re-checks every stop and driver in the database (status, capacity, cash limit, open shift) and drops what no longer holds.

### Standard — adds

- `RoutePlans(Id, HubId, PlanDate, Version, Status, Solver, SolverVersion, InputHash, CreatedAt)` with `Draft → Published | Discarded`; one `Draft` per hub and day (partial unique index `(TenantId, HubId, PlanDate) WHERE "Status" = 'Draft'`), so two dispatchers cannot optimise the same day at once.
- Constraints sent: vehicle capacity in grams, volume and parcel count (`domains/logistics/volumetric-weight-pricing.md`), time windows from `domains/logistics/delivery-time-slots.md` in seconds from the route start (converted from Cairo time once), service time per stop (default 6 min; buildings without lifts more), shift end, vehicle skills (cold box, van), and the driver's cash headroom (`CashLimitMinor − CashInHandMinor`) as a capacity on the COD amounts (`domains/logistics/driver-cash-wallets.md`).
- Planned durations use a time-of-day factor per hub band (Cairo morning and evening peaks) when the routing engine has no live traffic; the factors are stored rows, tuned from actual trips.
- The dispatcher may move, swap or pin stops in the draft; each edit bumps the draft version and a job recomputes ETAs; publishing a stale draft version → `409 EDIT_CONFLICT`.
- Publish in one transaction: guarded `Draft → Published`; per route (drivers in `Id` order) one set-based `UPDATE "Deliveries" … WHERE "Id" IN (…) AND ("Status" = 'Unassigned' OR` a failed parcel due today with no driver`)` returning what it took (a failed parcel keeps `Failed` until `OutForDelivery`), one conditional capacity and cash increment on the driver, one insert of `DeliveryAssignments` with `RouteId`; stops not taken are marked `Dropped` with the reason and listed to the dispatcher.
- Failed parcels due today join the snapshot through the rule of `domains/logistics/delivery-attempts-rescheduling.md` (`Status = 'Failed'`, no driver, `NextAttemptOn <= Today`).
- Customers get a narrowed window from the planned ETA (e.g. 2 hours inside their slot) after publish, through the outbox.

### Advanced — adds

- Mid-day re-plan only re-orders a driver's stops not yet attempted; parcels already picked up never move to another driver except through the supervisor handover of delivery-assignment.
- Pickup-and-delivery pairs (merchant pickups on the same route) are sent as shipments so the solver keeps pickup before drop.
- Planned vs actual distance, duration and stop order are stored per route for `domains/logistics/courier-performance-kpis.md`; drivers who reorder stops are not penalised automatically.
- Fallback when the solver fails or times out: a nearest-neighbour order per zone, plan flagged `Heuristic`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 1,800 stops for one hub | Clustered by zone into solves of ≤ 300 stops each, run in parallel jobs; one draft per hub with all routes |
| A delivery is cancelled after the solve, before publish | Its guarded update matches no row; stop `Dropped` with reason `NoLongerOpen`; the other stops keep their order |
| A dispatcher assigned one stop by hand while the draft was open | Publish skips it (no longer `Unassigned`, or a failed parcel that already has a driver); dropped and listed, never reassigned |
| Driver's route COD total 9,000.00, cash headroom 6,000.00 | The solver capacity keeps it under 6,000.00; if cash changed before publish, the conditional driver update fails and publish returns `409 DRIVER_NOT_AVAILABLE` with `{ DriverId }` (capacity or cash headroom gone) |
| Time window 10:00–12:00 Cairo on the day clocks change for summer time | Windows converted with the zone rules of that date (`backend/data/time-zones.md`), never a fixed `+02:00` |
| A stop with a pin 40 km into the desert | Matrix returns no route; stop unassigned with `Unroutable`; the customer is asked to re-pin |
| Snapshot request with a delivery id of another tenant (crafted draft edit) | Draft edits are validated against the plan's tenant-filtered stops; unknown id → `404`; nothing is sent to the solver |
| Data at 100×: 5,000 stops per hub per day | Full matrix would be 25M elements; per-zone clusters of ≤ 300 make 90k elements each on self-hosted OSRM (a few seconds); publish is a fixed number of statements per route, not per stop |
| Twice / parallel: two dispatchers press "optimise" for the same hub and day | Partial unique index on the `Draft`; the second gets `409 PLAN_IN_PROGRESS` with the running plan |
| Twice / parallel: "publish" pressed twice | Guarded `Draft → Published`; the second gets `409 PLAN_NOT_DRAFT`; assignments created once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PublishRoutePlan(Ctx: TCtx, PlanId: string, Version: number, Today: string, Now: Date) {
  RequirePermission(Ctx, "Dispatch.PublishRoutes")
  return db.transaction(async (Tx) => {
    const [Plan] = await Tx.update(RoutePlans).set({ Status: "Published", PublishedAt: Now, PublishedBy: Ctx.UserId })
      .where(and(eq(RoutePlans.Id, PlanId), eq(RoutePlans.TenantId, Ctx.TenantId), inArray(RoutePlans.HubId, Ctx.HubIds), eq(RoutePlans.Status, "Draft"), eq(RoutePlans.Version, Version)))
      .returning({ Id: RoutePlans.Id })
    if (!Plan) throw new AppError("PLAN_NOT_DRAFT", 409)
    const RouteList = await Tx.select({ Id: Routes.Id, DriverId: Routes.DriverId }).from(Routes)
      .where(and(eq(Routes.TenantId, Ctx.TenantId), eq(Routes.PlanId, Plan.Id))).orderBy(Routes.DriverId)
    const Stops = await Tx.select({ RouteId: RouteStops.RouteId, DeliveryId: RouteStops.DeliveryId }).from(RouteStops)
      .where(and(eq(RouteStops.TenantId, Ctx.TenantId), inArray(RouteStops.RouteId, RouteList.map((R) => R.Id))))
    const Dropped: string[] = []
    for (const R of RouteList) {
      const Ids = Stops.filter((S) => S.RouteId === R.Id).map((S) => S.DeliveryId)
      const Taken = await Tx.update(Deliveries)
        .set({ DriverId: R.DriverId, Status: sql`CASE WHEN ${Deliveries.Status} = 'Unassigned' THEN 'Assigned' ELSE ${Deliveries.Status} END`, Version: sql`${Deliveries.Version} + 1` })
        .where(and(eq(Deliveries.TenantId, Ctx.TenantId), inArray(Deliveries.Id, Ids), or(eq(Deliveries.Status, "Unassigned"),
          and(eq(Deliveries.Status, "Failed"), isNull(Deliveries.DriverId), lte(Deliveries.NextAttemptOn, Today)))))
        .returning({ Id: Deliveries.Id, Cod: Deliveries.CodAmountMinor })
      const TakenIds = new Set(Taken.map((T) => T.Id))
      Dropped.push(...Ids.filter((Id) => !TakenIds.has(Id)))
      if (Taken.length === 0) continue
      const Cash = Taken.reduce((Sum, T) => Sum + T.Cod, 0n)
      const [Ok] = await Tx.update(Drivers)
        .set({ OpenCount: sql`${Drivers.OpenCount} + ${Taken.length}`, ExpectedCashMinor: sql`${Drivers.ExpectedCashMinor} + ${Cash}` })
        .where(and(eq(Drivers.Id, R.DriverId), eq(Drivers.TenantId, Ctx.TenantId), eq(Drivers.Status, "Active"),
          sql`${Drivers.OpenCount} + ${Taken.length} <= ${Drivers.MaxOpen}`,
          sql`${Drivers.CashInHandMinor} + ${Drivers.ExpectedCashMinor} + ${Cash} <= ${Drivers.CashLimitMinor}`))
        .returning({ Id: Drivers.Id })
      if (!Ok) throw new AppError("DRIVER_NOT_AVAILABLE", 409, { DriverId: R.DriverId })
      await Tx.insert(DeliveryAssignments).values(Taken.map((T) => ({ TenantId: Ctx.TenantId, DeliveryId: T.Id, DriverId: R.DriverId, RouteId: R.Id, Status: "Offered", OfferedAt: Now, AssignedBy: Ctx.UserId })))
    }
    if (Dropped.length) await Tx.update(RouteStops).set({ Dropped: true })
      .where(and(eq(RouteStops.TenantId, Ctx.TenantId), inArray(RouteStops.DeliveryId, Dropped), inArray(RouteStops.RouteId, RouteList.map((R) => R.Id))))
    await EnqueueMany(Tx, Ctx.TenantId, RouteList.map((R) => ({ Name: "NotifyDriverRoute", Data: { RouteId: R.Id }, DedupeKey: `Route:${R.Id}:Published` })))
    return { PlanId: Plan.Id, Dropped }
  })
}
```

Drivers are updated in `Id` order, so two publishes for neighbouring hubs sharing a driver never deadlock; a driver over capacity or cash rolls back the whole publish with his id, and the dispatcher edits the draft. Statements grow with routes (about 40 a hub), not stops. `Today` is the hub's Cairo date, so failed parcels due for re-attempt are taken and keep `Failed` until the driver posts `OutForDelivery`. The open-shift check of delivery-assignment's `AssignDelivery` belongs in the driver update too (left out for length). Typechecked with drizzle-orm 0.45 and TypeScript 5.9 against stub tables.

Other stacks: same transaction shape; VROOM and OSRM are HTTP services usable from any language.

## Verify

- [ ] `[M]` `EXPLAIN` of the snapshot query uses `(TenantId, HubId, Status)`; the solver payload contains no names or phones.
- [ ] `[S]` A delivery assigned by hand after the solve is dropped at publish, not reassigned.
- [ ] `[S]` Publishing the same draft twice creates one set of assignments.
- [ ] `[S]` A route whose COD total exceeds the driver's headroom fails publish with `409 DRIVER_NOT_AVAILABLE` and assigns nothing.
- [ ] `[A]` A solver timeout produces a `Heuristic` draft and an alert, not an empty day.

## Pitfalls

- **Home-made TSP in JS over a straight-line matrix** → routes through the Nile and the Ring Road twice → established solver on road distances.
- **Writing the solver's answer straight into deliveries** → stops cancelled or assigned meanwhile get overwritten → draft plus guarded publish.
- **Solving inside the dispatcher's request** → timeouts and duplicate paid solves on retry → job with `InputHash`.
- **Ignoring cash on the route** → drivers carry more COD than their limit allows → cash headroom as a solver capacity.

## Related

`domains/logistics/delivery-assignment.md` · `domains/maps/geocoding-distance.md` · `domains/logistics/delivery-time-slots.md` · `domains/logistics/driver-cash-wallets.md` · `domains/logistics/delivery-attempts-rescheduling.md` · `backend/reliability/long-jobs-progress-resume.md` · `backend/reliability/outbound-calls.md` · `security/personal-data.md`
