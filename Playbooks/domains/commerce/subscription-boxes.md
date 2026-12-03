# Subscription boxes (recurring physical orders)

- **Situation:** a box or a refill shipped every week or month (coffee, water, diapers, pet food, "اشتراك شهري في بوكس"), skip next delivery, swap items, pause, change the address before the box ships, the card renewal fails, COD subscriptions, an item out of stock on generation day, "I got two boxes this month", "my box came after I cancelled".
- **Skip when:** the billing side alone (plans, invoices per period, dunning) for software or services is `domains/billing/subscriptions.md`; a one-off pre-order is `domains/commerce/pre-orders-backorders.md`.
- **Decision:** each subscription generates one ordinary order per cycle date, guarded by a unique `SubscriptionCycles(SubscriptionId, CycleDate)` row claimed in the same transaction that creates the order and advances `NextShipDate`, so reruns and parallel workers can never ship a cycle twice; customer changes (skip, swap, address, pause, cancel) are accepted only before the cycle's cutoff in Cairo local dates and otherwise apply to the next cycle; the generated order goes through the normal checkout pricing, stock reservation and payment paths. Lead times, cutoffs, price-change notice and substitution rules are the owner's settings.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One box product, fixed interval, prepaid by saved card or COD |
| Standard | Skips, swaps, pauses, cutoffs, out-of-stock handling, failed payments |
| Advanced | Curated monthly editions, add-ons per cycle, thousands of boxes generated per day |

## Rules

### Minimum — always, never cut

- One order per `(SubscriptionId, CycleDate)`: the cycle row is inserted with `ON CONFLICT DO NOTHING` before the order is created; no row back means this cycle was already handled.
- `NextShipDate` advances with a guarded update (`WHERE "NextShipDate" = $current`) in the same transaction, from the previous ship date, never from today, so a late run does not drift the schedule; weekly plans add `IntervalDays`, monthly plans use the anchor-day month math of `domains/billing/subscriptions.md`.
- Cycle and cutoff dates are Cairo local `date` values; "today" is computed with `Africa/Cairo` rules (`backend/data/time-zones.md`), never UTC midnight.
- The generated order is priced on the server from the subscription's price rule and snapshotted like any order (`domains/commerce/cart-checkout.md`); the job never trusts a total stored on the subscription without recomputing taxes and shipping.
- Every subscription read and write filters by `TenantId` and, on customer routes, by the caller's `CustomerId`; another customer's subscription → `404 SUBSCRIPTION_NOT_FOUND`.
- No payment or courier call inside the generation transaction: the charge and label are enqueued (`Enqueue`) and run after commit.

### Standard — adds

- Cutoff: changes to the upcoming cycle are allowed while `today(Cairo) < CycleDate − CutoffDays` (default 3); after that → `409 CYCLE_LOCKED` with the next editable cycle date, and the change applies from the next cycle.
- Skip is a row `SubscriptionSkips(TenantId, SubscriptionId, CycleDate)` unique; the generator records the cycle as `Skipped` and advances. Pause stores `ResumeOn`; cancel stops future cycles, and an already-generated cycle ships unless its order can still be cancelled through the state machine.
- Price: locked at subscribe time for the owner's period, then changes only after a notice to the customer (default 14 days before the first affected cycle; confirm with the lawyer); the order line snapshots the price used.
- Out of stock on generation: the order creation runs in a savepoint; the owner's rule picks: an approved substitute variant, ship the rest and credit the missing line (`domains/commerce/store-credit.md`), or mark the cycle `Failed` and notify. Never silently skip.
- Payment: saved-card charge enqueued per order (`domains/payments-egypt/saved-cards-tokenization.md`); a failed charge holds the order (not shipped) and starts dunning (`domains/billing/dunning.md`); after the owner's retries the cycle is cancelled and stock released. COD subscriptions generate COD orders; refusals count toward the customer's COD block (`domains/commerce/customer-accounts.md`) and pause the subscription at the threshold.
- Missed cycles (job down for days): cycles older than the grace window (default 2 days) are recorded `Skipped` with reason `Missed`, never shipped in a pile; the customer is told.
- The address and box contents are snapshotted on each generated order; editing the subscription changes only future cycles.

### Advanced — adds

- Curated editions: `BoxEditions(TenantId, PlanId, EditionMonth)` with their lines, published before the first cutoff of the month; generation reads the edition, never the "current" product list.
- Generation sharded by subscription id with `FOR UPDATE SKIP LOCKED`; stock for the next day's cycles reserved a day ahead to warn buyers early.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Generation job runs twice for the same day, or two workers overlap | Second insert of `(SubscriptionId, CycleDate)` matches nothing; one order |
| Customer skips 4 days before a cycle with a 3-day cutoff | Skip row stored; the generator records `Skipped` and advances |
| Customer changes the address 1 day before shipping | `409 CYCLE_LOCKED { NextEditableCycle }`; this box goes to the old address, the change applies next cycle |
| Monthly plan anchored on the 31st | Ships Feb 28/29, then back to Mar 31 (anchor day kept) |
| One item of the box out of stock on generation day | Owner's rule: substitute, or ship without it and credit its share; the cycle never disappears |
| Saved card declined | Order held unshipped, dunning starts; no second order for the same cycle on retry |
| Job down for 5 days, weekly plan | The missed cycle older than the grace window is recorded `Skipped (Missed)`; the next cycle ships normally |
| Customer opens another customer's subscription id | `404 SUBSCRIPTION_NOT_FOUND` |
| Data at 100× (60,000 boxes due on the 1st) | Due list by index `(Status, NextShipDate)`, batches of 500, one short transaction per subscription with `SKIP LOCKED`; charges and labels drained by jobs under provider rate limits |
| Twice / parallel: customer taps "skip" twice | Unique skip row; the second returns the same result |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const SubscriptionCycles = pgTable("SubscriptionCycles", {
  TenantId: uuid("TenantId").notNull(),
  SubscriptionId: uuid("SubscriptionId").notNull(),
  CycleDate: date("CycleDate").notNull(),
  Outcome: text("Outcome").$type<"Pending" | "Ordered" | "Skipped" | "Failed">().notNull(),
  Reason: text("Reason").$type<"Customer" | "Missed">(),
  OrderId: uuid("OrderId"),
}, (T) => [primaryKey({ columns: [T.TenantId, T.SubscriptionId, T.CycleDate] })])

type TDue = { Id: string; TenantId: string; NextShipDate: string }
type TCreateOrder = (Tx: TTx, Sub: TDue) => Promise<{ OrderId: string } | { Failed: string }>

export async function GenerateDueCycles(CutoffDate: string, OldestShippable: string, CreateOrder: TCreateOrder) {
  const Due = await db.execute<{ Id: string }>(sql`
    SELECT "Id" FROM "BoxSubscriptions"
    WHERE "Status" = 'Active' AND "NextShipDate" <= ${CutoffDate}::date
    ORDER BY "NextShipDate", "Id" LIMIT 500`)
  let Done = 0
  for (const { Id } of Due) {
    await db.transaction(async (Tx) => {
      const [Sub] = await Tx.execute<TDue>(sql`
        SELECT "Id", "TenantId", "NextShipDate"::text AS "NextShipDate" FROM "BoxSubscriptions"
        WHERE "Id" = ${Id} AND "Status" = 'Active' AND "NextShipDate" <= ${CutoffDate}::date
        FOR UPDATE SKIP LOCKED`)
      if (!Sub) return
      const Claimed = await Tx.insert(SubscriptionCycles)
        .values({ TenantId: Sub.TenantId, SubscriptionId: Sub.Id, CycleDate: Sub.NextShipDate, Outcome: "Pending" })
        .onConflictDoNothing().returning({ CycleDate: SubscriptionCycles.CycleDate })
      if (Claimed.length > 0) {
        const [Skip] = await Tx.execute(sql`SELECT 1 FROM "SubscriptionSkips" WHERE "TenantId" = ${Sub.TenantId} AND "SubscriptionId" = ${Sub.Id} AND "CycleDate" = ${Sub.NextShipDate}::date`)
        const Missed = Sub.NextShipDate < OldestShippable
        const Result = Skip || Missed ? null : await CreateOrder(Tx, Sub)
        const Outcome = !Result ? "Skipped" : "OrderId" in Result ? "Ordered" : "Failed"
        await Tx.update(SubscriptionCycles).set({ Outcome, Reason: Missed ? "Missed" : Skip ? "Customer" : null, OrderId: Result && "OrderId" in Result ? Result.OrderId : null })
          .where(and(eq(SubscriptionCycles.TenantId, Sub.TenantId), eq(SubscriptionCycles.SubscriptionId, Sub.Id), eq(SubscriptionCycles.CycleDate, Sub.NextShipDate)))
        if (Outcome === "Failed" || Missed) await Enqueue(Tx, Sub.TenantId, "Subscription.NotifyCycleNotShipped", { SubscriptionId: Sub.Id, CycleDate: Sub.NextShipDate })
      }
      await Tx.execute(sql`UPDATE "BoxSubscriptions" SET "NextShipDate" = CASE WHEN "IntervalDays" IS NOT NULL THEN "NextShipDate" + "IntervalDays"
          ELSE (date_trunc('month', "NextShipDate") + interval '1 month')::date
            + (LEAST("AnchorDay", EXTRACT(DAY FROM date_trunc('month', "NextShipDate") + interval '2 month' - interval '1 day')::int) - 1) END
        WHERE "TenantId" = ${Sub.TenantId} AND "Id" = ${Sub.Id} AND "NextShipDate" = ${Sub.NextShipDate}::date`)
      Done++
    })
  }
  return Done
}
```

`CreateOrder` builds the cycle's order through the normal pricing and reservation code inside a savepoint and returns `{ Failed }` instead of throwing on `OUT_OF_STOCK`, so the cycle row and the date advance still commit. `CutoffDate` is today in Cairo plus the lead days; `OldestShippable` is today in Cairo minus the grace days (`YYYY-MM-DD` strings compare correctly). Weekly plans set `IntervalDays`; monthly plans leave it `NULL` and keep `AnchorDay` (1–31), clipped to the month's last day. A subscription behind by several cycles moves one cycle per run; the job repeats until the due list is empty.

Other stacks: the same unique cycle row works with any scheduler; a cron that "creates orders for subscriptions due today" without it double-ships on every rerun.

## Verify

- [ ] `[M]` Running the generator twice for the same date creates one order per subscription.
- [ ] `[M]` A cycle computed at 00:30 Cairo time uses the Cairo date, not the UTC date.
- [ ] `[S]` An address change after the cutoff returns 409 and leaves the generated order's snapshot unchanged.
- [ ] `[S]` A declined card never leads to a shipped order or a second order for that cycle.
- [ ] `[A]` 60,000 due boxes are generated without one failure blocking the rest.

## Pitfalls

- **`NextShipDate = today + interval`** → schedule drifts every late run → advance from the previous ship date.
- **No unique cycle row** → reruns ship two boxes → `(SubscriptionId, CycleDate)` claim first.
- **Charging the card inside the generation transaction** → locks held for seconds, double charge on retry → enqueue after commit.
- **Shipping every missed cycle after an outage** → a pile of boxes on one day → record missed cycles as skipped.

## Related

`domains/billing/subscriptions.md` · `domains/billing/dunning.md` · `domains/payments-egypt/saved-cards-tokenization.md` · `domains/commerce/cart-checkout.md` · `backend/workflows/scheduled-jobs.md` · `backend/data/time-zones.md`
