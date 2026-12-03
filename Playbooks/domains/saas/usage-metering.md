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
- `EventKey` is derived from the business fact (`sms:<MessageId>`, `api:<RequestId>`), never generated fresh on each attempt.
- Quantities are integers in the meter's smallest unit (messages, requests, bytes, seconds); never floats. Prices per unit follow `backend/data/money.md`.
- The event is written in the same transaction as the business action when both are in our database, or after the provider confirms (SMS accepted) when the action is external.
- `TenantId` comes from the server context, never from the event body of a client.

### Standard — adds

- Meters are a closed list with unit and aggregation (`sum`, `max`, `unique count`); an unknown meter → `422`.
- A period is a calendar month in the tenant zone (`backend/data/time-zones.md`) or the subscription period (`domains/billing/subscriptions.md`); an event belongs to the period of `OccurredAt`.
- Aggregation job keeps `UsageTotals(TenantId, Meter, PeriodStart, Quantity)` up to date by summing events by `RecordedAt` watermark (`> LastAggregatedRecordedAt`), so late events with an old `OccurredAt` are still picked up.
- Close: an invoice for a period is issued after a grace window (default 48 h after period end); at close the period's total is frozen in `UsagePeriods.Status = closed`.
- Late events: `OccurredAt` in a closed period → counted in the current open period with `LateFromPeriod` set, and visible as such on the next invoice. The owner may choose "drop late events older than N days" instead.
- Events with `OccurredAt` in the future beyond a small skew (default 5 min) or older than the retention window → rejected with `422`, logged.
- Usage shown to tenants reads `UsageTotals`, labelled "updated N minutes ago", never sums raw events per page view.
- Quota checks on hot paths use the plan-limit counter (`domains/saas/plans-limits.md`), not the event table.
- Corrections (refund of usage, a bug that over-counted) are negative events with their own `EventKey` and a reason, never deletes.

### Advanced — adds

- `UsageEvents` partitioned by month; old partitions archived after the retention period (`backend/data/data-retention.md`).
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
| Aggregation job crashes mid-run | Watermark not advanced; the next run recomputes from the old watermark; totals are recomputed sums, not increments, for the affected keys |
| Meter price changes mid-month | Invoice uses the price version effective per the owner's rule (default: price at period start), recorded on the line |
| Old usage counted in a counter column with no events | Migration creates one opening event per tenant and meter with key `opening:<Period>`; history before it is not reconstructed |
| Data at 100×: 50M events a month | Partitioned by month, index `(TenantId, Meter, OccurredAt)`; aggregation by `RecordedAt` ranges in batches; dashboards read totals only |
| Twice / parallel: two aggregation jobs run at once | `singletonKey` per meter or an advisory lock; totals are written with `INSERT … ON CONFLICT … DO UPDATE SET "Quantity" = EXCLUDED."Quantity"` from a full recompute of the touched keys, so double runs cannot double-add |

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
}, (T) => [
  uniqueIndex("UsageEventsKey").on(T.TenantId, T.Meter, T.EventKey),
  index("UsageEventsRecorded").on(T.RecordedAt),
])

export const RecordUsage = (Tx: TTx, TenantId: string, Meter: TMeter, Quantity: bigint, OccurredAt: Date, EventKey: string) =>
  Tx.insert(UsageEvents).values({ TenantId, Meter, Quantity, OccurredAt, EventKey }).onConflictDoNothing()

export async function RecomputeTotals(Tx: TTx, Keys: { TenantId: string; Meter: string; PeriodStart: Date; PeriodEnd: Date }[]) {
  for (const K of Keys) {
    await Tx.execute(sql`
      INSERT INTO "UsageTotals" ("TenantId", "Meter", "PeriodStart", "Quantity")
      SELECT ${K.TenantId}, ${K.Meter}, ${K.PeriodStart}, COALESCE(SUM("Quantity"), 0) FROM "UsageEvents"
      WHERE "TenantId" = ${K.TenantId} AND "Meter" = ${K.Meter} AND "OccurredAt" >= ${K.PeriodStart} AND "OccurredAt" < ${K.PeriodEnd}
      ON CONFLICT ("TenantId", "Meter", "PeriodStart") DO UPDATE SET "Quantity" = EXCLUDED."Quantity"`)
  }
}
```

The job finds touched keys from events with `RecordedAt` after the watermark, maps each to its open period (late ones to the current period), and recomputes only those.

## Verify

- [ ] `[M]` Sending the same event key 10 times, in parallel, stores one row.
- [ ] `[S]` An event for a closed period appears on the next invoice as late, and the closed invoice is unchanged.
- [ ] `[S]` Running aggregation twice gives the same totals.
- [ ] `[A]` A month's partition with 50M rows aggregates within the job's window.

## Pitfalls

- **`UPDATE … SET "Count" = "Count" + 1` as the only record** → retries double-count, nothing to audit or recompute → events with keys.
- **Aggregating by `OccurredAt > last run`** → late events never counted → watermark on `RecordedAt`.
- **Editing issued invoices for late usage** → disputes and tax problems → next period.

## Related

`domains/saas/plans-limits.md` · `domains/billing/subscriptions.md` · `domains/billing/vat-egypt.md` · `backend/reliability/idempotency.md` · `backend/data/money.md`
