# Customer health scores

- **Situation:** "which clients are about to churn", a health score per tenant for customer success, red/amber/green list for account managers, "usage dropped 40% this month", renewal risk before a contract ends, "why is this client red?", a reseller asking for the health of its clients.
- **Skip when:** fewer than ~50 paying tenants, where the founder knows every account; product analytics already lives in a tool that owns these numbers. Cohort and churn metrics over time: `backend/reporting/cohorts-metrics.md`; alerts on sudden business-metric changes: `backend/reporting/metric-anomaly-alerts.md`.
- **Decision:** health is a nightly snapshot per live tenant (`TenantHealthSnapshots(TenantId, Day, ModelVersion)`) computed in one set-based statement from daily rollups (`TenantDailyStats`), never from raw events or tenant content; the formula is a versioned, documented weighting of a few explainable components (activity per seat, key-feature adoption, trend, billing, support), each stored next to the score so "why is it red" is answered from the row; scores are internal to our staff, new, sandbox and inactive tenants get no score, and a drop opens one deduplicated customer-success task. Weights, bands and windows are defaults when the project has none; the owner's model wins. Tenant scoping, staff-only access and recompute-not-patch stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A weekly list of tenants by active users per seat and last login, read by staff |
| Standard | Nightly scores with components, bands, drop alerts as tasks, model versions |
| Advanced | Segment-specific weights, renewal-risk view, partner rollups, model checked against actual churn |

## Rules

### Minimum — always, never cut

- Inputs are aggregates per tenant and day (active users, seats, key-feature use, past-due invoices, urgent tickets) from rollups (`backend/reporting/time-series-rollups.md`); the job never reads tenant business content (orders, messages, patients).
- Scores are visible only in the staff console (`domains/saas/admin-console.md`); no customer-facing endpoint returns them, and they never appear in tenant exports or emails.
- Only tenants with `Kind = 'live'`, `Status = 'active'` and older than 14 days are scored; younger ones show `onboarding`, sandboxes and internal or demo tenants are excluded.
- Every ratio guards its denominator (`GREATEST(Seats, 1)`); a tenant with no history in the comparison window gets a neutral trend, not zero.

### Standard — adds

- Default model (version 3): Activity 30 (active users in 7 days ÷ seats, capped at 1), Adoption 25 (key features used in 28 days ÷ key features), Trend 20 (active users now ÷ 28 days ago, capped at 1), Billing 15 (0 with any past-due invoice), Support 10 (1 − urgent tickets in 30 days ÷ 5). Score is an integer 0–100; bands `healthy` ≥ 70, `watch` 40–69, `at_risk` < 40.
- Each snapshot stores `Components` (the five values); the console shows them with the weights, so staff see what moved.
- A new formula is a new `ModelVersion`; old snapshots are never rewritten, and both versions run side by side for at least 2 weeks before switching dashboards.
- A drop of 15 points or more against 7 days earlier, or a move into `at_risk`, creates one task for the account owner with `DedupeKey HealthDrop:<TenantId>:<IsoWeek>` (`backend/workflows/reminders-escalations.md`).
- Drop alerts are muted for weeks marked as public holidays in the dated calendar table (Eid, Ramadan hours), because every tenant dips together (`backend/data/working-days-holidays-calendar.md`).
- The job takes `pg_try_advisory_xact_lock`, writes with `ON CONFLICT … DO UPDATE`, and re-running a day after late rollups recomputes that day.
- Staff lists of `at_risk` tenants read the index `(Day, ModelVersion, Score)`, paginated.

### Advanced — adds

- Weights per segment (seats band, industry template); renewal-risk view combines band with contract end date (`domains/crm/contract-renewals.md`).
- A reseller sees health bands of its own child tenants only, if the owner allows, through the partner path (`domains/saas/reseller-partner-hierarchies.md`); siblings of other partners never.
- Quarterly back-test: share of churned tenants that were `at_risk` 60 days before; the model changes only with that evidence.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Tenant created 5 days ago | Band `onboarding`, no score, no drop alert |
| Tenant with 0 seats recorded (owner only, seats not tracked) | Denominator 1; activity capped at 1; no division error |
| No stats 28 days ago (new data source) | Trend counts as 1 (neutral); the component notes "no baseline" |
| Eid week: every tenant's activity drops 50% | Scores computed as usual; drop tasks muted for the holiday week |
| Formula weights changed | New `ModelVersion` rows; version 3 history unchanged; dashboards say which version they show |
| Tenant asks support "what is our health score?" | Not exposed; staff answer from the components in their own words if the owner allows |
| Sandbox or internal demo tenant with heavy use | Excluded from scoring and from portfolio averages |
| Rollups for yesterday are recomputed after late events | The job re-runs the day; upsert replaces the score; the drop task is not duplicated (`DedupeKey`) |
| Reseller staff requests health of a tenant under another reseller | `404`; partner access is limited to its own subtree |
| Data at 100×: 50k live tenants | One `INSERT … SELECT` over one day of rollups (index `(Day, TenantId)`), seconds not minutes; no per-tenant query loop |
| Twice / parallel: the nightly job starts twice | Advisory lock: the second exits; even without it the primary key and upsert leave one row per tenant, day and version |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const TenantHealthSnapshots = pgTable("TenantHealthSnapshots", {
  TenantId: uuid("TenantId").notNull(),
  Day: date("Day").notNull(),
  ModelVersion: integer("ModelVersion").notNull(),
  Score: integer("Score").notNull(),
  Band: text("Band").notNull(),
  Components: jsonb("Components").notNull(),
}, (T) => [primaryKey({ columns: [T.TenantId, T.Day, T.ModelVersion] }), index("HealthByDay").on(T.Day, T.ModelVersion, T.Score)])

export async function SnapshotHealth(Day: string) {
  await db.transaction(async (Tx) => {
    const [Lock] = await Tx.execute<{ Ok: boolean }>(sql`SELECT pg_try_advisory_xact_lock(hashtext('TenantHealth')) AS "Ok"`)
    if (!Lock?.Ok) return
    await Tx.execute(sql`
      INSERT INTO "TenantHealthSnapshots" ("TenantId", "Day", "ModelVersion", "Score", "Band", "Components")
      SELECT S."TenantId", S."Day", 3, C."Score",
        CASE WHEN C."Score" >= 70 THEN 'healthy' WHEN C."Score" >= 40 THEN 'watch' ELSE 'at_risk' END,
        jsonb_build_object('Activity', X."Activity", 'Adoption', X."Adoption", 'Trend', X."Trend", 'Billing', X."Billing", 'Support', X."Support", 'NoBaseline', P."TenantId" IS NULL)
      FROM "TenantDailyStats" S
      JOIN "Tenants" T ON T."Id" = S."TenantId" AND T."Kind" = 'live' AND T."Status" = 'active' AND T."CreatedAt" < S."Day" - 14
      LEFT JOIN "TenantDailyStats" P ON P."TenantId" = S."TenantId" AND P."Day" = S."Day" - 28
      CROSS JOIN LATERAL (SELECT
        round(LEAST(1, S."ActiveUsers7d"::numeric / GREATEST(S."Seats", 1)), 3) AS "Activity",
        round(LEAST(1, S."KeyFeaturesUsed28d"::numeric / GREATEST(S."KeyFeaturesTotal", 1)), 3) AS "Adoption",
        CASE WHEN COALESCE(P."ActiveUsers7d", 0) = 0 THEN 1 ELSE round(LEAST(1, S."ActiveUsers7d"::numeric / P."ActiveUsers7d"), 3) END AS "Trend",
        CASE WHEN S."OpenPastDueInvoices" > 0 THEN 0 ELSE 1 END AS "Billing",
        round(GREATEST(0, 1 - S."UrgentTickets30d"::numeric / 5), 3) AS "Support") X
      CROSS JOIN LATERAL (SELECT round(30 * X."Activity" + 25 * X."Adoption" + 20 * X."Trend" + 15 * X."Billing" + 10 * X."Support")::int AS "Score") C
      WHERE S."Day" = ${Day}::date
      ON CONFLICT ("TenantId", "Day", "ModelVersion") DO UPDATE
        SET "Score" = EXCLUDED."Score", "Band" = EXCLUDED."Band", "Components" = EXCLUDED."Components"`)
  })
}
```

The model version (3) and its weights live in code next to their documentation, so a change is a reviewed commit and a new version number. `Day` is the tenant-zone business day that the rollups were built for; the job runs after the rollup job (`backend/workflows/scheduled-jobs.md`).

## Verify

- [ ] `[M]` No customer route or export returns a health score (route inventory test).
- [ ] `[M]` Tenants younger than 14 days, sandboxes and canceled tenants have no snapshot.
- [ ] `[S]` Re-running a day produces the same scores and no second drop task.
- [ ] `[S]` A tenant's components add up to its score with the documented weights.
- [ ] `[A]` The back-test report shows the share of churned tenants that were `at_risk` 60 days earlier.

## Pitfalls

- **Score without components** → "why red?" has no answer and staff stop trusting it → store components.
- **Reading tenant content to compute health** → privacy problem and slow jobs → rollups only.
- **Rewriting history when the formula changes** → trends jump overnight → model versions.
- **Per-tenant loop in the app** → hours at scale → one set-based statement.

## Related

`backend/reporting/cohorts-metrics.md` · `backend/reporting/time-series-rollups.md` · `backend/reporting/metric-anomaly-alerts.md` · `domains/saas/admin-console.md` · `domains/crm/contract-renewals.md` · `backend/workflows/reminders-escalations.md`
