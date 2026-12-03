# Ride-hailing dispatch

- **Situation:** a rider requests a ride and we match the nearest suitable driver, offers that expire after a few seconds, "two riders got the same driver", driver accepts after the rider cancelled, surge pricing in rush hour or rain, upfront fares, cancellation and no-show fees, dispatch fairness between drivers, "ليه السواق ده بياخد كل الطلبات", scooters, cars and minibuses.
- **Skip when:** jobs are parcels planned ahead in routes (`domains/logistics/route-optimisation.md`) or restaurant orders timed to the kitchen (`domains/logistics/food-delivery-dispatch.md`); a white-label dispatch product owns matching and we only read its trips.
- **Decision:** dispatch is a server-side loop that offers a trip to one driver at a time (or a small batch, first acceptance wins), reserving him with a conditional update `WHERE "State" = 'Available'`; acceptance is two guarded updates in one transaction (offer still pending and unexpired, trip still `Searching`), so a driver never holds two trips and a trip never gets two drivers; the fare is an upfront quote from versioned rates with a capped, recorded surge multiplier the rider accepted. Timeouts, radii, caps and codes are defaults when the project has none; database-decided matching, the tenant filter, fresh-location rules and rider and driver privacy stay absolute. Ride-hailing is regulated in Egypt (licensing, data and fare rules): confirm current obligations with the owner's lawyer.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One city, a few hundred drivers, nearest available driver, one offer at a time |
| Standard | Offer timeouts and fallback, ETA-based ranking, fairness, upfront fares, cancellation and no-show fees, surge |
| Advanced | Batched offers, trip chaining (next request before drop-off), hot positions outside Postgres, demand forecasting, fraud signals |

## Rules

### Minimum — always, never cut

- `Trips(Id, RiderId, Status, DriverId, QuoteId, PickupLat, PickupLng, …)` moves `Searching → DriverAssigned → DriverArrived → InProgress → Completed`, plus `Cancelled` and `NoDriverFound`, only by guarded updates on the current status; one active trip per rider (partial unique `(TenantId, RiderId) WHERE "Status" IN ('Searching', 'DriverAssigned', 'DriverArrived', 'InProgress')`).
- Driver availability is one column `Drivers.State` (`Offline`, `Available`, `Offered`, `OnTrip`); offering sets `Offered` with `WHERE "State" = 'Available'`, accepting sets `OnTrip` with `WHERE "State" = 'Offered'`; ending, declining or expiring returns `Available` and stamps `IdleSince`.
- Candidates come from latest positions newer than 60 s (`mobile/background-location.md` `CurrentLocations`), within a radius (default 3 km, widening to 6 km), eligible for the vehicle class and with valid documents (`domains/logistics/fleet-drivers.md`); stale or mock-flagged positions are skipped, never assumed near.
- The rider and driver ids come from the session; a trip, offer or quote id that is not theirs → `404`; the request is idempotent per client key (`backend/reliability/idempotency.md`).
- The rider sees the driver's position only while assigned and in progress; phone numbers go through number masking; after completion neither side sees the other's number or exact location.

### Standard — adds

- `TripOffers(Id, TripId, DriverId, OfferedAt, ExpiresAt, Status)` with `Pending → Accepted | Declined | Expired | Lost`; default `ExpiresAt` = 15 s; an expiry job (or the dispatch loop) expires pending offers, frees the driver and moves to the next candidate; a driver who declined or let an offer expire is not offered that trip again.
- Ranking: straight-line prefilter to the nearest 10, then road ETA through the routing matrix (`domains/maps/geocoding-distance.md`); among drivers whose ETA is within 60 s of the best, offer first to the one idle longest. Acceptance rate is computed without offers that expired while the driver's app was offline.
- After 3 rounds or 2 minutes without acceptance the trip ends `NoDriverFound`, with no charge and a message; never left `Searching`.
- Upfront fare: base + per km + per minute on the routed estimate, from a `RateVersions` row of `domains/logistics/zones-pricing.md` style, in piasters, times the surge multiplier, rounded once; the quote stores lines, multiplier and expiry (default 2 min); requesting with an expired quote → `409 QUOTE_EXPIRED` with a fresh one.
- The final fare equals the upfront fare unless the rider changes the destination or waiting passes the free minutes; the recompute rule is written once and the receipt shows the lines.
- Surge per zone recomputed every minute from open requests vs available drivers over the last 5 minutes; multipliers come from a stepped table, change at most one step per minute and never exceed the stored cap; the multiplier the rider saw is the one charged.
- Cancellations: rider free within 2 min of assignment, then a fee; after the driver's geofenced `DriverArrived` (`domains/logistics/tracking-status.md` style hysteresis) and 5 min waiting, a no-show fee; a driver cancellation sends the trip back to `Searching` excluding him and counts on his record.
- Cash trips follow `domains/logistics/driver-cash-wallets.md` (`Collected` full fare, `TripEarning` his share); card trips charge after completion with the quote's amount.

### Advanced — adds

- Batched offers to the top 3 at once with first-acceptance-wins; the losers' offers become `Lost` and they are freed at once.
- Trip chaining: a driver within 3 minutes of drop-off may receive the next offer; he stays `OnTrip` and the next trip waits for completion.
- Above about 2,000 position updates per second, hot positions move to Redis GEO with Postgres keeping the trip record; matching still reserves drivers in Postgres.
- Fraud signals: GPS jumps, rider and driver accounts on one device, repeated short cash trips between the same pair.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two dispatch loops offer the same driver to two riders in the same millisecond | `WHERE "State" = 'Available'` lets one reserve him; the other loop moves to its next candidate |
| Driver accepts 16 s after a 15 s offer | Offer guard `"ExpiresAt" > now()` fails → `409 OFFER_EXPIRED`; the trip has moved on |
| Rider cancels while the driver taps accept | Both are guarded on `Searching`; if the cancel commits first the accept marks the offer `Lost`, frees the driver and answers `409 TRIP_NOT_AVAILABLE` |
| Surge rises from 1.2 to 1.6 between quote and request | The quote's 1.2 is honoured until `ExpiresAt`; after it, `409 QUOTE_EXPIRED` and a new quote shows 1.6 |
| Nearest driver's position is 3 minutes old | Skipped; a driver 1 km further with a 10 s old fix gets the offer |
| No driver within 6 km after 3 rounds | `NoDriverFound`, no charge, the rider is told; nothing stays `Searching` |
| Rider taps "request" twice | Same idempotency key → the same trip; a different key while a trip is active → `409 TRIP_ALREADY_ACTIVE` from the partial unique index |
| Rider polls another rider's trip id, or a driver reads or accepts a trip or offer he was never offered | `404` (`OFFER_NOT_FOUND` on accept); no position, name or phone returned |
| Ramadan, 20 minutes before iftar: requests triple in Nasr City | Surge steps up one level a minute to the cap; offers widen the radius; `NoDriverFound` rate is the alarm, not a silent queue |
| Data at 100×: 20k online drivers pinging every 4 s (5k updates/s), 50 requests/s | Latest positions upserted in batches per device upload; candidate search on the GiST index `(TenantId, Location)` (needs `btree_gist`, `domains/maps/geocoding-distance.md`) with `LIMIT 10`; one conditional update per offer; hot positions move to Redis GEO past ~2k updates/s |
| Twice / parallel: the driver app retries "accept" after a timeout | The offer is already `Accepted` by him: the retry returns 200 with the same trip |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function AcceptOffer(TenantId: string, DriverId: string, OfferId: string, Now: Date) {
  const Result = await db.transaction(async (Tx) => {
    const [Offer] = await Tx.update(TripOffers).set({ Status: "Accepted", RespondedAt: Now })
      .where(and(eq(TripOffers.Id, OfferId), eq(TripOffers.TenantId, TenantId), eq(TripOffers.DriverId, DriverId), eq(TripOffers.Status, "Pending"), gt(TripOffers.ExpiresAt, Now)))
      .returning({ TripId: TripOffers.TripId })
    if (!Offer) {
      const [Same] = await Tx.select({ TripId: TripOffers.TripId, Status: TripOffers.Status }).from(TripOffers)
        .where(and(eq(TripOffers.Id, OfferId), eq(TripOffers.TenantId, TenantId), eq(TripOffers.DriverId, DriverId)))
      if (!Same) throw new AppError("OFFER_NOT_FOUND", 404)
      return Same.Status === "Accepted" ? { TripId: Same.TripId } : { Error: "OFFER_EXPIRED" as const }
    }
    const [Trip] = await Tx.update(Trips).set({ Status: "DriverAssigned", DriverId, AssignedAt: Now })
      .where(and(eq(Trips.Id, Offer.TripId), eq(Trips.TenantId, TenantId), eq(Trips.Status, "Searching"))).returning({ Id: Trips.Id })
    if (!Trip) {
      await Tx.update(TripOffers).set({ Status: "Lost" }).where(and(eq(TripOffers.Id, OfferId), eq(TripOffers.TenantId, TenantId)))
      await Tx.update(Drivers).set({ State: "Available", IdleSince: Now })
        .where(and(eq(Drivers.Id, DriverId), eq(Drivers.TenantId, TenantId), eq(Drivers.State, "Offered")))
      return { Error: "TRIP_NOT_AVAILABLE" as const }
    }
    const [Driver] = await Tx.update(Drivers).set({ State: "OnTrip" })
      .where(and(eq(Drivers.Id, DriverId), eq(Drivers.TenantId, TenantId), eq(Drivers.State, "Offered"))).returning({ Id: Drivers.Id })
    if (!Driver) throw new AppError("DRIVER_STATE_CONFLICT", 409)
    await Tx.insert(Outbox).values({ TenantId, AggregateId: Trip.Id, Topic: "TripAssigned", DedupeKey: `Trip:${Trip.Id}:Assigned`, Payload: { TripId: Trip.Id, DriverId } })
      .onConflictDoNothing({ target: [Outbox.TenantId, Outbox.DedupeKey], where: sql`"DedupeKey" IS NOT NULL` })
    return { TripId: Trip.Id }
  })
  if ("Error" in Result) throw new AppError(Result.Error ?? "OFFER_EXPIRED", 409)
  return Result
}
```

The lost-race branch returns instead of throwing, so marking the offer `Lost` and freeing the driver commit before the `409` is raised; a thrown error inside would roll that back and leave the driver stuck as `Offered` until the expiry job. The retry branch makes a repeated accept return the same trip; an offer id that is not this driver's is `404`, never a hint that it exists. Typechecked with drizzle-orm 0.45 and TypeScript 5.9 against stub tables.

Other stacks: the same two guarded updates in one transaction; Redis-only matching still needs the database to decide the final assignment.

## Verify

- [ ] `[M]` 50 parallel offers aimed at one available driver reserve him exactly once.
- [ ] `[M]` A rider cannot read a trip that is not his (404), and no phone number appears in trip responses.
- [ ] `[S]` Accept after cancel returns `409 TRIP_NOT_AVAILABLE` and the driver is `Available` again.
- [ ] `[S]` A trip without acceptance for 2 minutes ends `NoDriverFound`.
- [ ] `[A]` With batched offers to 3 drivers, one accepts and the other two offers end `Lost` with their drivers freed.

## Pitfalls

- **Picking the driver in memory and writing the trip** → one driver on two trips at rush hour → conditional reservation on `State`.
- **Throwing after marking the offer lost** → the rollback leaves drivers stuck `Offered` → return, commit, then raise.
- **Surge recomputed at charge time** → riders pay a multiplier they never saw → multiplier stored on the accepted quote.
- **Nearest by stale GPS** → offers to drivers who left the area minutes ago → freshness filter before distance.

## Related

`domains/maps/geocoding-distance.md` · `mobile/background-location.md` · `domains/logistics/fleet-drivers.md` · `domains/logistics/driver-cash-wallets.md` · `domains/logistics/zones-pricing.md` · `backend/reliability/idempotency.md` · `backend/api/realtime-sse.md` · `security/personal-data.md`
