# Vendor performance and penalties

- **Situation:** measuring marketplace vendors (late shipment rate, cancellation rate, lost disputes, slow replies), warnings, fines for cancelling after acceptance, pushing bad vendors down in search, longer payout holding, suspension, vendor appeals, "the courier was late, not me", "they penalised me for one order out of three", a vendor faking "shipped".
- **Skip when:** one seller only; or the marketplace has no service levels it enforces (then show the numbers in the vendor dashboard and stop).
- **Decision:** metrics are computed from facts the vendor cannot type (courier first scan for "shipped", the buyer's own cancel request for "buyer-requested"), counted per vendor per Cairo day in `VendorDailyStats` and summed over a rolling window; a daily job compares each rate with the dated policy row and issues at most one action per `(VendorId, Metric, Kind, PeriodKey)`, only above a minimum sample; money penalties are vendor ledger entries keyed by the incident, reversed by a reversing entry on a won appeal, and suspension always needs a person. Thresholds, windows, fees and codes are policy data the owner sets, and names and codes the project already uses win; idempotent issuance, evidence-based facts and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Dashboard of rates, manual warnings and suspension by staff |
| Standard | Daily job with dated thresholds, warnings, per-incident fees, search demotion, appeals, exclusions |
| Advanced | Tiered vendor levels with rewards, payout holding by tier, predictive alerts, buyer compensation from fees |

## Rules

### Minimum — always, never cut

- Facts come from the system, not the vendor: `ShippedAt` is the courier's first scan (`domains/logistics/tracking-status.md`), or for self-ship vendors a tracking number validated with the carrier; a cancellation is `BuyerRequested` only when the buyer's account issued it; disputes count as lost only when resolved against the vendor (`domains/marketplace/disputes.md`).
- `VendorDailyStats(TenantId, VendorId, Day, Accepted, Shipped, ShippedLate, VendorCancelled, Delivered, DisputesLost)` changes by relative updates in the transaction of the event that causes it, keyed by the Cairo day of the event (`backend/data/denormalised-counters.md`).
- Rates in basis points: late shipment = `ShippedLate / Shipped`, vendor cancellation = `VendorCancelled / Accepted`, defect = `DisputesLost / Delivered`, over the window (default 30 Cairo days, excluding today).
- No automatic action below the minimum sample (default 20 orders in the window): one late order out of three is shown, never punished.
- Vendors read only their own metrics, the orders behind each numerator and their own penalties (`VendorId` from the session, with `TenantId`); another vendor's penalty id → `404 PENALTY_NOT_FOUND`. Staff actions need a server-checked permission and are audited (`backend/data/audit-log.md`).

### Standard — adds

- `PerformancePolicies(Id, TenantId, Metric, WarnBps, PenaltyBps, SuspendBps, MinSample, ValidFrom, ValidTo)` effective-dated (`backend/data/effective-dating.md`); the evaluation uses the row valid on the evaluation day and stores its id on every action.
- Ladder: warning → demotion (a bounded ranking factor, e.g. ×0.7, read by `domains/marketplace/search-ranking.md`) → longer payout holding (`domains/marketplace/vendor-payouts.md`) → `SuspensionReview` queue; staff confirm suspension through the vendor state machine (`domains/marketplace/vendor-onboarding.md`).
- `VendorPenalties` unique `(TenantId, VendorId, Metric, Kind, PeriodKey)` with `PeriodKey` = Cairo month, so a rerun or a second worker issues nothing new.
- Per-incident fee (cancelling an accepted order, default 50.00): a `Penalty` entry in `VendorLedgerEntries` with `ReferenceType = 'VendorOrder'`, unique `(TenantId, ReferenceType, ReferenceId, Kind)`, against `AvailableBalance` (may go negative and is netted, never debited from the bank). Whether a fee carries VAT and how it is invoiced is a dated setting confirmed with the owner's accountant (`domains/marketplace/vendor-subscriptions-fees.md`).
- Exclusions: `MetricExclusions(VendorOrderId, Metric, Reason)` for courier failures, platform outages, buyer-caused delays and won appeals; the stats are adjusted by a relative decrement in the same transaction as the exclusion.
- Appeals: within 7 days of an action, with evidence uploads; a won appeal sets the action `Reversed`, writes a reversing ledger entry for any fee, and adds the exclusion; nothing is deleted.
- Recovery: a demotion or holding extension ends when the rate stays below `PenaltyBps` for 14 consecutive evaluations.

### Advanced — adds

- Vendor tiers (top-rated, standard, at risk) recomputed monthly from the same stats; top-rated vendors get shorter holding and a ranking badge.
- Part of a cancellation fee credited to the affected buyer as a voucher, by the same incident key.
- Forecast alerts when the projected month-end rate crosses a threshold, sent before any action.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Vendor clicks "shipped" but the courier's first scan is 3 days after `ShipBy` | Counted late; the vendor's click is not the fact |
| 2 late of 3 shipped in the window (67%) | Shown in the dashboard; no action, below `MinSample` |
| Courier missed the pickup it was booked for | Exclusion `CourierFailure` from the courier event; the order leaves the numerator |
| Vendor messages the buyer to cancel "from his side" | Only a cancel issued by the buyer's account counts as `BuyerRequested`; a vendor-set reason is `VendorCancelled` |
| Job runs twice on the same day, or two workers overlap | Unique key per vendor, metric, kind and month: one warning, one notification |
| Threshold changed from 4% to 3% on the 15th | Evaluations from the 15th use the new row; actions before keep the old policy id |
| Appeal won for a 50.00 cancellation fee | Reversing `PenaltyReversal` entry +50.00; action `Reversed`; the order excluded from the rate |
| Vendor A requests `/penalties/:id` of vendor B | `404 PENALTY_NOT_FOUND` |
| Data at 100×: 20k vendors, 2M vendor orders a month | Daily job reads 30 `VendorDailyStats` rows per vendor through the primary key `(TenantId, VendorId, Day)`, vendors in pages of 500; no scan of order tables |
| Twice / parallel: cancellation event replayed by the queue | `Penalty` entry unique per vendor order; the stats increment happens in the same transaction as the guarded status change, so a replay that changes nothing adds nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function EvaluateVendor(TenantId: string, VendorId: string, Today: string, Policies: TPolicy[]) {
  const [S] = await db.select({
    Shipped: sql<number>`COALESCE(SUM(${VendorDailyStats.Shipped}), 0)::int`,
    ShippedLate: sql<number>`COALESCE(SUM(${VendorDailyStats.ShippedLate}), 0)::int`,
    Accepted: sql<number>`COALESCE(SUM(${VendorDailyStats.Accepted}), 0)::int`,
    VendorCancelled: sql<number>`COALESCE(SUM(${VendorDailyStats.VendorCancelled}), 0)::int`,
    DisputesLost: sql<number>`COALESCE(SUM(${VendorDailyStats.DisputesLost}), 0)::int`,
    Delivered: sql<number>`COALESCE(SUM(${VendorDailyStats.Delivered}), 0)::int`,
  }).from(VendorDailyStats).where(and(eq(VendorDailyStats.TenantId, TenantId), eq(VendorDailyStats.VendorId, VendorId),
    gte(VendorDailyStats.Day, sql`${Today}::date - 30`), lt(VendorDailyStats.Day, Today)))
  const Counts: Record<TPolicy["Metric"], [number, number]> = { LateShipment: [S.ShippedLate, S.Shipped], VendorCancellation: [S.VendorCancelled, S.Accepted], Defect: [S.DisputesLost, S.Delivered] }
  return db.transaction(async (Tx) => {
    const Issued: string[] = []
    for (const P of Policies) {
      const [Num, Den] = Counts[P.Metric]
      if (Den < P.MinSample) continue
      const RateBps = Math.floor((Num * 10_000) / Den)
      const Kind = RateBps >= P.SuspendBps ? "SuspensionReview" : RateBps >= P.PenaltyBps ? "Demotion" : RateBps >= P.WarnBps ? "Warning" : null
      if (!Kind) continue
      const [Row] = await Tx.insert(VendorPenalties).values({ TenantId, VendorId, Metric: P.Metric, Kind, PeriodKey: Today.slice(0, 7), RateBps, PolicyId: P.Id, Status: "Active" })
        .onConflictDoNothing({ target: [VendorPenalties.TenantId, VendorPenalties.VendorId, VendorPenalties.Metric, VendorPenalties.Kind, VendorPenalties.PeriodKey] })
        .returning({ Id: VendorPenalties.Id })
      if (Row) Issued.push(Row.Id)
    }
    await EnqueueMany(Tx, TenantId, Issued.map((Id) => ({ Name: "Vendor.NotifyPenalty", Data: { PenaltyId: Id }, DedupeKey: `Penalty:${Id}` })))
    return Issued
  })
}
```

`Policies` are the rows valid on `Today` (a Cairo date). Counts are integers well inside `Number` range; the rate is floored, so 299 late of 10,000 is 299 bp and does not cross a 300 bp threshold. `SuspensionReview` only queues the vendor for a person; it never changes the vendor's status by itself.

Other stacks: daily counters plus one idempotent insert per action; any SQL database.

## Verify

- [ ] `[M]` A vendor-set "shipped" without a courier scan does not count as shipped on time.
- [ ] `[M]` No action is issued for a vendor below `MinSample`.
- [ ] `[S]` Running the evaluation twice on one day issues one action per metric and kind.
- [ ] `[S]` A won appeal leaves the ledger with the fee and its reversal, and the rate without the order.
- [ ] `[A]` A vendor moving to top-rated gets the shorter holding on new releases only.

## Pitfalls

- **"Shipped" taken from the vendor's button** → vendors mark everything shipped on time → courier scan.
- **Rates recomputed by scanning all orders nightly** → job takes hours at scale and drifts from the dashboard → daily counters summed over the window.
- **Deleting a penalty after an appeal** → no record that the money moved back → reversing entry and `Reversed` status.

## Related

`domains/marketplace/vendor-payouts.md` · `domains/marketplace/search-ranking.md` · `domains/marketplace/vendor-onboarding.md` · `domains/marketplace/disputes.md` · `domains/logistics/tracking-status.md` · `backend/data/denormalised-counters.md` · `backend/data/effective-dating.md` · `backend/data/audit-log.md`
