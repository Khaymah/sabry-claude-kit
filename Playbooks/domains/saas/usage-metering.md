# Usage metering

- **Situation:** "charge per SMS sent / per API call / per GB", usage-based billing, monthly usage totals per tenant, events arriving late or twice, usage shown on a dashboard, quotas from usage.
- **Skip when:** pricing is flat per plan with count limits only (`domains/saas/plans-limits.md`); or a metering service (Stripe Meters, Orb, Lago) receives the events and owns aggregation.
- **Decision:** every billable action writes one `UsageEvents` row with a producer-chosen unique `EventKey`, the tenant, the meter, the quantity and the time it happened; totals are aggregated per `(TenantId, Meter, Period)` from events by a job, and an invoiced period is closed: late events after close go to the next open period, never edit an issued invoice. Meter names, periods and grace windows below are defaults when the project has none; the owner's billing rules win. Idempotent counting, integer quantities, tenant filter and money in minor units stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Usage shown to tenants or used for quotas, not yet billed |
| Standard | Usage billed monthly, late and duplicate events, a usage dashboard |
| Advanced | Millions of events a day, tiered or volume pricing, real-time quota checks, events from several services |

## Rules

### Minimum — always, never cut

- `UsageEvents(TenantId, Meter, Quantity bigint, OccurredAt timestamptz, RecordedAt, EventKey)` with unique `(TenantId, Meter, EventKey)`; insert with `ON CONFLICT DO NOTHING`, so a retried producer counts once (`backend/reliability/idempotency.md`).
- `EventKey` is derived from the business fact (`sms:<MessageId>`, `api:<RequestId>`), never generated fresh on each attempt; at most 200 chars.
- Quantities are integers in the meter's smallest unit (messages, requests, bytes, seconds); never floats. Prices per unit follow `backend/data/money.md`.
- The event is written in the same transaction as the business action when both are in our database, or after the provider confirms (SMS accepted) when the action is external.
- `TenantId` comes from the server context, never from the event body of a client.

### Standard — adds

- Meters are a closed list with unit and aggregation (`sum`, `max`, `unique count`); an unknown meter → `422`.
- A period is a calendar month in the tenant zone (`backend/data/time-zones.md`) or the subscription period (`domains/billing/subscriptions.md`); an event belongs to the period of `OccurredAt`.
- Each event gets a `BilledPeriodStart`, `NULL` on insert; the aggregation job sets it for unassigned events (the period of `OccurredAt` if still open, else the current open period) and recomputes `UsageTotals(TenantId, Meter, PeriodStart, Quantity)` as a sum by `BilledPeriodStart`, so late events are never lost and never land in a closed total.
- Close: an invoice for a period is issued after a grace window (default 48 h after period end); close runs under the same advisory lock as aggregation, assigns and sums one last time, then sets `UsagePeriods.Status = closed`.
- Late events: `OccurredAt` in a closed period → counted in the current open period with `LateFromPeriod` set, and visible as such on the next invoice. The owner may choose "drop late events older than N days" instead.
- Events with `OccurredAt` in the future beyond a small skew (default 5 min) or older than the retention window → rejected with `422`, logged.
- Usage shown to tenants reads `UsageTotals`, labelled "updated N minutes ago", never sums raw events per page view.
- Quota checks on hot paths use the plan-limit counter (`domains/saas/plans-limits.md`), not the event table.
- Corrections (refund of usage, a bug that over-counted) are negative events with their own `EventKey` and a reason, never deletes.

### Advanced — adds

- `UsageEvents` partitioned by month; the unique key must then include the partition column (`(TenantId, Meter, EventKey, OccurredAt)`), so producers send the fact's own time, identical on every retry; old partitions archived after the retention period (`backend/data/data-retention.md`).
- Events from other services through an outbox or a queue with at-least-once delivery; the unique key makes it effectively once.
- Tiered and volume pricing computed at invoice time from the frozen total, recorded per tier on the invoice lines.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Producer retries the same event 5 times after timeouts | One row; four inserts hit the unique key and are ignored |
| Event for Nov 30 23:50 Cairo arrives Dec 1 02:00 Cairo, November still open (within grace) | Counted in November |
| Same event arrives Dec 5, November already invoiced | Counted in December with `LateFromPeriod = November` |
| Event from a tenant that was deleted | Rejected and logged; never attached to another tenant |
| Quantity `0`, negative from a client, or `1e21` | `0` ignored; negative only from internal correction paths; out-of-range → `422`; `bigint` end to end |
| Aggregation job crashes mid-run | The transaction rolls back; events still have `BilledPeriodStart IS NULL` and the next run picks them up; totals are recomputed sums, not increments |
| Meter price changes mid-month | Invoice uses the price version effective per the owner's rule (default: price at period start), recorded on the line |
| Old usage counted in a counter column with no events | Migration creates one opening event per tenant and meter with key `opening:<Period>`; history before it is not reconstructed |
| Data at 100×: 50M events a month | Partitioned by month with the unique key widened to `(TenantId, Meter, EventKey, OccurredAt)` (PostgreSQL requires the partition column in it; Advanced), index `(TenantId, Meter, OccurredAt)`; aggregation picks unassigned events through a partial index `WHERE "BilledPeriodStart" IS NULL`, in batches; dashboards read totals only |
| Twice / parallel: two aggregation jobs run at once | `pg_try_advisory_xact_lock` on the job name: the second run gets no lock and exits; totals are written with `INSERT … ON CONFLICT … DO UPDATE SET "Quantity" = EXCLUDED."Quantity"` from a full recompute of the touched keys, so double runs cannot double-add |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const UsageEvents = pgTable("UsageEvents", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  Meter: text("Meter").notNull(),
  Quantity: bigint("Quantity", { mode: "bigint" }).notNull(),
  OccurredAt: timestamp("OccurredAt", { withTimezone: true }).notNull(),
  RecordedAt: timestamp("RecordedAt", { withTimezone: true }).notNull().defaultNow(),
  EventKey: text("EventKey").notNull(),
  BilledPeriodStart: timestamp("BilledPeriodStart", { withTimezone: true }),
}, (T) => [
  uniqueIndex("UsageEventsKey").on(T.TenantId, T.Meter, T.EventKey),
  index("UsageEventsUnassigned").on(T.RecordedAt).where(sql`"BilledPeriodStart" IS NULL`),
  index("UsageEventsPeriod").on(T.TenantId, T.Meter, T.BilledPeriodStart),
])

export const RecordMeterUsage = (Tx: TTx, TenantId: string, Meter: TMeter, Quantity: bigint, OccurredAt: Date, EventKey: string) =>
  Tx.insert(UsageEvents).values({ TenantId, Meter, Quantity, OccurredAt, EventKey }).onConflictDoNothing()

export async function RecomputeTotals(Tx: TTx, Keys: { TenantId: string; Meter: string; PeriodStart: Date }[]) {
  if (Keys.length === 0) return
  const Values = sql.join(Keys.map((K) => sql`(${K.TenantId}::uuid, ${K.Meter}::text, ${K.PeriodStart.toISOString()}::timestamptz)`), sql`, `)
  await Tx.execute(sql`
    INSERT INTO "UsageTotals" ("TenantId", "Meter", "PeriodStart", "Quantity")
    SELECT K."TenantId", K."Meter", K."PeriodStart", COALESCE(SUM(E."Quantity"), 0)
    FROM (VALUES ${Values}) AS K("TenantId", "Meter", "PeriodStart")
    LEFT JOIN "UsageEvents" E ON E."TenantId" = K."TenantId" AND E."Meter" = K."Meter" AND E."BilledPeriodStart" = K."PeriodStart"
    GROUP BY K."TenantId", K."Meter", K."PeriodStart"
    ON CONFLICT ("TenantId", "Meter", "PeriodStart") DO UPDATE SET "Quantity" = EXCLUDED."Quantity"`)
}
```

Under `pg_try_advisory_xact_lock`, the job sets `BilledPeriodStart` on a batch of unassigned events (late ones to the current open period, with `LateFromPeriod`), then recomputes only the keys it touched in one set-based statement over index `UsageEventsPeriod`, never one query per key. `RecordMeterUsage` is named apart from `RecordUsage` of `ai/cost-limits.md`, which records model tokens.

## Verify

- [ ] `[M]` Sending the same event key 10 times, in parallel, stores one row.
- [ ] `[S]` An event for a closed period appears on the next invoice as late, and the closed invoice is unchanged.
- [ ] `[S]` Running aggregation twice gives the same totals.
- [ ] `[A]` A month's partition with 50M rows aggregates within the job's window.

## Pitfalls

- **`UPDATE … SET "Count" = "Count" + 1` as the only record** → retries double-count, nothing to audit or recompute → events with keys.
- **Aggregating by `OccurredAt > last run`** → late events never counted → assign a billed period to every unassigned event.
- **Editing issued invoices for late usage** → disputes and tax problems → next period.

## Related

`domains/saas/plans-limits.md` · `domains/billing/subscriptions.md` · `domains/billing/vat-egypt.md` · `backend/reliability/idempotency.md` · `backend/data/money.md`
