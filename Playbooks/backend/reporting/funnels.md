# Conversion funnels

- **Situation:** "where do users drop off", visited → added to cart → checkout → paid, signup funnel, step conversion rates, time to convert, "the funnel says more people paid than started checkout", funnel by device or source.
- **Skip when:** an analytics tool already computes funnels from the same events and the app only links to it; or only counts per event are needed (a count per step is not a funnel).
- **Decision:** a funnel is a named, versioned definition (ordered steps, a conversion window measured from the entry step, the counting unit) evaluated per unit with strict order: a unit reaches step N only through its first step-N event after its step N−1 time and inside the window; counts are distinct units, a paid step comes from `Orders.PaidAt`, never from a client event, and results are computed by a job per entry day and stored. Window, step limits and codes are defaults when the project has none; the tenant filter and the business-table source for money steps are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One fixed funnel, small data, computed on request over a short range |
| Standard | Several funnels, stored daily results, late events, breakdowns, identity merge |
| Advanced | Event store in a warehouse or ClickHouse, many ad-hoc funnels, sampling |

## Rules

### Minimum — always, never cut

- The unit is a person: `UserId` when known, else `AnonymousId` mapped through `IdentityLinks (TenantId, AnonymousId, UserId)` written at login, so a visitor who logs in at checkout is one unit.
- Count distinct units per step, never events: ten cart adds by one person are one unit at that step.
- Order is enforced: step N's time is the first step-N event at or after step N−1's time. An event before the previous step does not count.
- The window (default 7 days) runs from the entry step's time, not from the previous step.
- Units belong to the local day of their entry step (tenant zone, `backend/data/time-zones.md`); an entry within one window after the same unit's earlier entry is not a new entry, so a unit is counted once per window.
- Steps backed by business facts read business tables (`Orders.PaidAt` for "Paid"); events only for behaviour the database does not record.
- Internal users and test tenants (`IsInternal`) are excluded; the tenant filter sits on every source.
- Definitions are validated at the edge: 2 to 8 steps from the event catalog, window 1 hour to 30 days, range at most 92 days → `400 VALIDATION_FAILED`.
- Conversion % = units at step N ÷ units at step 0; zero entrants → `null`, shown as "—".

### Standard — adds

- `FunnelResults (TenantId, FunnelKey, Version, EntryDay, StepIndex, Units, ComputedAt)` primary key on the first five; the screen sums `Units` over entry days; a unit can appear on two entry days only when they are more than one window apart, which the screen states.
- A job recomputes an entry day when events for it arrive late (up to the 7-day event acceptance window) and recomputes the last `Window + 1` days nightly.
- Entry days whose window has not ended are flagged `Partial` and never compared with complete days in one chart.
- Changing steps, order or window is a new `Version`; results of two versions are never added.
- Breakdowns use a property of the entry event (device, source) from an allow-list, top 20 values plus "Other".
- Median time between steps comes from the same evaluation, stored per step.

### Advanced — adds

- Funnels over a warehouse event store; ClickHouse `windowFunnel` when events live there, with the same unit and window definitions.
- Sampled funnels show their sample rate and an error margin; money steps are never sampled.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Unit adds to cart, then views the product, never adds again | Reaches "Viewed" only; the earlier cart add is before the view and does not count |
| Visitor browses anonymously and logs in at checkout | `IdentityLinks` maps the anonymous id to the user; counted once through every step |
| Same person on phone and laptop, logged in on both | One unit; anonymous-only sessions on a second device stay separate (stated in the screen's help) |
| Entry 31 Jan 23:50 Cairo, paid 1 Feb 00:20 | Belongs to the 31 January entry day and counts as converted |
| Paid 8 days after entry with a 7-day window | Not converted for this funnel version |
| Order paid, then refunded | Converted (default); a funnel that needs net conversion defines its paid step as "paid and not fully refunded" in a new version |
| Entry day yesterday, window 7 days | `Partial` until the window ends; its rate is not compared with complete days |
| Zero entrants on a day | Units 0 at every step, rates `null` |
| `FunnelKey` of another tenant or a `Steps` list of 30 | `404 FUNNEL_NOT_FOUND`; `400 VALIDATION_FAILED` |
| Data at 100×: 50M events a month | The job reads one entry day plus its window through `Events (TenantId, Name, EventTime)` for the funnel's step names only and `Orders (TenantId, PaidAt)`; the screen reads at most 92 × 8 result rows |
| Twice / parallel: two recompute jobs for one funnel and entry day | Advisory lock in the transaction, then delete and insert: both produce the same rows |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RecomputeFunnelDay(TenantId: string, Def: TFunnelDef, EntryDay: string, Zone: string) {
  const { Start, End } = DayBounds(EntryDay, Zone)
  const Window = sql`${Def.WindowHours} * interval '1 hour'`
  const Names = sql.join(Def.Steps.map((S) => sql`${S}`), sql`, `)
  const Steps = Def.Steps.map((Name, I) => I === 0
    ? sql`S0 AS (SELECT "UnitId", min("At") AS "T0", min("At") AS "T" FROM Units WHERE "Name" = ${Name} GROUP BY "UnitId" HAVING min("At") >= ${Start} AND min("At") < ${End})`
    : sql`${sql.raw(`S${I}`)} AS (SELECT P."UnitId", P."T0", min(U."At") AS "T" FROM ${sql.raw(`S${I - 1}`)} P
        JOIN Units U ON U."UnitId" = P."UnitId" AND U."Name" = ${Name} AND U."At" >= P."T" AND U."At" < P."T0" + ${Window}
        GROUP BY P."UnitId", P."T0")`)
  const Counts = sql.join(Def.Steps.map((_, I) => sql`SELECT ${I}::int AS "StepIndex", count(*)::int AS "Units" FROM ${sql.raw(`S${I}`)}`), sql` UNION ALL `)
  await db.transaction(async (Tx) => {
    await Tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`Funnel:${TenantId}:${Def.Key}:${EntryDay}`}))`)
    await Tx.delete(FunnelResults).where(and(eq(FunnelResults.TenantId, TenantId), eq(FunnelResults.FunnelKey, Def.Key), eq(FunnelResults.Version, Def.Version), eq(FunnelResults.EntryDay, EntryDay)))
    await Tx.execute(sql`
      WITH Units AS (
        SELECT COALESCE(L."UserId", E."UserId", E."AnonymousId") AS "UnitId", E."Name", E."EventTime" AS "At"
        FROM "Events" E
        LEFT JOIN "IdentityLinks" L ON L."TenantId" = E."TenantId" AND L."AnonymousId" = E."AnonymousId"
        WHERE E."TenantId" = ${TenantId} AND E."IsInternal" = false AND E."Name" IN (${Names})
          AND E."EventTime" >= ${Start} - ${Window} AND E."EventTime" < ${End} + ${Window}
        UNION ALL
        SELECT O."UserId", 'OrderPaid', O."PaidAt" FROM "Orders" O
        WHERE O."TenantId" = ${TenantId} AND O."UserId" IS NOT NULL AND O."IsDeleted" = false
          AND O."PaidAt" >= ${Start} - ${Window} AND O."PaidAt" < ${End} + ${Window}
      ), ${sql.join(Steps, sql`, `)}
      INSERT INTO "FunnelResults" ("TenantId", "FunnelKey", "Version", "EntryDay", "StepIndex", "Units", "ComputedAt")
      SELECT ${TenantId}::uuid, ${Def.Key}, ${Def.Version}::int, ${EntryDay}::date, C."StepIndex", C."Units", now() FROM (${Counts}) C`)
  })
}
```

`S0` keeps units whose first entry in the look-back window falls on this day, so re-entries inside the window do not start a second funnel. `Def` is loaded from the code catalog by `FunnelKey` after the request is validated, so step names are catalog values, `sql.raw` only ever receives the generated CTE names `S0…S7`, and every value travels as a parameter. `OrderPaid` is a reserved step name backed by `Orders`; a client event with that name is rejected by the event catalog. Identity links are written once per anonymous id at login (`ON CONFLICT DO NOTHING`).

Other stacks: the same CTE chain runs in BigQuery or Postgres replicas; ClickHouse uses `windowFunnel(window)(timestamp, cond1, cond2, …)`.

## Verify

- [ ] `[M]` A fixture with a cart add before the view does not convert that unit.
- [ ] `[M]` Step counts never increase from one step to the next.
- [ ] `[M]` The paid step equals the number of distinct entrants with a paid order inside the window, from `Orders`.
- [ ] `[S]` A late event for last Tuesday changes Tuesday's stored results after the job.
- [ ] `[S]` Running the recompute twice in parallel leaves identical rows.
- [ ] `[A]` Warehouse and Postgres results for one day match.

## Pitfalls

- **Counting events per step** → step 2 larger than step 1 → distinct units.
- **Any-order matching** → users who bought then browsed inflate conversion → strict order.
- **Window from the previous step** → long chains convert after weeks → window from entry.
- **Paid step from a client event** → ad blockers and retries skew revenue funnels → `Orders`.

## Related

`backend/reporting/event-tracking.md` · `backend/reporting/report-definitions.md` · `backend/reporting/cohorts-metrics.md` · `backend/data/time-zones.md` · `backend/reliability/background-jobs.md`
