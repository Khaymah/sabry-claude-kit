# Activation milestones and checklists

- **Situation:** "how many new accounts actually start using the product", defining the activation moment ("first invoice sent in the first 7 days"), a getting-started checklist whose ticks come from real actions, activation rate per signup week and per campaign, nudging accounts that signed up and stopped, "the checklist says done but they only loaded sample data".
- **Skip when:** the checklist UI, tours and empty states are all that is needed (`frontend/onboarding-tours.md`); tenant creation and setup steps (`domains/saas/tenant-onboarding.md`). This file is the server-side record of milestones and the activation metric.
- **Decision:** milestones are a catalog in code (key, unit tenant or user, the business fact that reaches it), recorded once per subject in `ActivationEvents` by the transaction that creates the fact, keeping the earliest time and ignoring sample data, imports and staff acting for the customer; when all required milestones exist, an `Activated` row is written in the same transaction. Checklists, activation rates per signup cohort (Cairo week) and nudges read these rows; a definition change is a new key, never a rewrite of history. Keys, windows and exclusions are defaults when the project has none; the owner's definition of "activated" wins. The tenant filter and "only real customer actions count" are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few milestones shown as a checklist, one activation definition |
| Standard | Activation rate per signup week and source, time to activate, nudges to stalled accounts |
| Advanced | Per-role or per-plan milestone sets, several definitions compared, activation predicting retention |

## Rules

### Minimum — always, never cut

- Catalog in code: `{ Key, Unit: "Tenant" | "User", Required, Label }`; the event that reaches a milestone is a business fact (an invoice sent, a product published, a teammate who accepted), never a click on the checklist or a client event.
- One row per `(TenantId, SubjectId, Key)`; written with `ON CONFLICT DO UPDATE SET "ReachedAt" = excluded."ReachedAt" WHERE excluded."ReachedAt" < "ActivationEvents"."ReachedAt"`, so later facts write nothing and an older backfilled fact moves the time earlier.
- The milestone row is written in the same transaction as the fact (or by its outbox handler, idempotent on the same key); a rolled-back invoice never ticks the box.
- Sample data (`IsSample = true`), imported rows and actions by staff impersonating the customer do not count; the writer receives the actor type and the source and skips them.
- Deleting the record later does not remove the milestone: it happened.
- `GET /me/activation` reads the session tenant's and user's rows only; it returns the catalog with `Done` and `ReachedAt` per item.

### Standard — adds

- `Activated` is a row of its own, inserted in the milestone's transaction when the count of the subject's required milestones equals the catalog's, with `ReachedAt` the latest of them. The writer first takes `pg_advisory_xact_lock` on the subject, so two transactions completing the last two milestones at once cannot each miss the other's row.
- Activation rate per signup cohort: cohort = Cairo week of the tenant's `CreatedAt` (`backend/data/time-zones.md`); activated = `Activated.ReachedAt` within 14 days of signup (fixed in the definition, so old cohorts do not keep improving). Time to activate = median of `ReachedAt − CreatedAt`.
- Breakdowns by first-touch source and campaign (`domains/growth/utm-attribution.md`) and by plan; internal and test tenants excluded.
- Stalled accounts (signed up, not activated after 2 days) are enrolled in a nudge journey that exits as soon as `Activated` exists (`domains/growth/lifecycle-messaging.md`).
- Changing the definition creates new keys (`ActivatedV2`); both are computed for an overlap period so the owner can compare.
- Backfill for existing tenants runs as a batched job from the business tables with the real first timestamps (`MIN("CreatedAt")`), flagged so it triggers no nudges or celebrations.

### Advanced — adds

- Milestone sets per role or plan (a cashier's checklist differs from the owner's), chosen from the catalog by the subject's role at read time.
- Correlate each milestone with 90-day retention per cohort to pick the activation definition from data, reviewed quarterly.

## Edge cases

| Case | Expected behaviour |
|---|---|
| New tenant clicks "load sample data", which creates 20 invoices | No milestone: sample rows are skipped; the checklist stays unticked |
| Tenant imports 10,000 old invoices on day 1 | Import source is skipped; "first invoice sent" waits for a real send |
| Support agent impersonates the owner and creates the first product | Not counted (actor type staff); the audit log shows the action |
| Two invoices sent in the same second for a new tenant | One row; the earlier `ReachedAt` kept by the conditional update |
| The first invoice is deleted a day later | Milestone and `Activated` stay; the checklist keeps the tick |
| Owner redefines activation to "3 invoices in 7 days" | New key `ActivatedV2`; old cohorts keep their V1 rate; both shown during the overlap |
| Backfill of 5,000 existing tenants | Milestones get historical timestamps; no nudge, email or confetti is triggered |
| Tenant signed up Sunday 23:30 Cairo | Belongs to the Cairo week of that Sunday, not the UTC day |
| `GET /me/activation?tenantId=<other tenant>` | The parameter is ignored; the session tenant's rows are returned; another tenant's data is never readable |
| Data at 100×: 50,000 signups a month, millions of invoices | The conditional upsert writes only on the first fact per milestone; cohort reports read a daily rollup, never scan invoices |
| Twice / parallel: the outbox handler for one fact runs twice, or the last two required milestones land in two transactions at once | Same key, conditional upsert: one row; the subject's advisory lock serialises the two writers, so the second sees the first's milestone and inserts `Activated` exactly once (without the lock neither sees both and `Activated` is never written) |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Milestones = {
  FirstProductPublished: { Unit: "Tenant", Required: true },
  FirstInvoiceSent: { Unit: "Tenant", Required: true },
  TeammateJoined: { Unit: "Tenant", Required: false },
} as const

type TMilestone = keyof typeof Milestones
const RequiredKeys = Object.entries(Milestones).filter(([, M]) => M.Required).map(([K]) => K)

export async function RecordMilestone(Tx: TTx, Fact: { TenantId: string; SubjectId: string; Key: TMilestone; At: Date; Source: "App" | "Import" | "Sample"; ActorType: "User" | "Staff" }) {
  if (Fact.Source !== "App" || Fact.ActorType !== "User") return
  await Tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`Activation:${Fact.TenantId}:${Fact.SubjectId}`}, 0))`)
  await Tx.insert(ActivationEvents).values({ TenantId: Fact.TenantId, SubjectId: Fact.SubjectId, Key: Fact.Key, ReachedAt: Fact.At })
    .onConflictDoUpdate({
      target: [ActivationEvents.TenantId, ActivationEvents.SubjectId, ActivationEvents.Key],
      set: { ReachedAt: sql`excluded."ReachedAt"` },
      setWhere: sql`excluded."ReachedAt" < ${ActivationEvents.ReachedAt}`,
    })
  await Tx.execute(sql`
    INSERT INTO "ActivationEvents" ("TenantId", "SubjectId", "Key", "ReachedAt")
    SELECT ${Fact.TenantId}::uuid, ${Fact.SubjectId}::uuid, 'Activated', max("ReachedAt")
    FROM "ActivationEvents"
    WHERE "TenantId" = ${Fact.TenantId}::uuid AND "SubjectId" = ${Fact.SubjectId}::uuid
      AND "Key" IN (SELECT jsonb_array_elements_text(${JSON.stringify(RequiredKeys)}::jsonb))
    HAVING count(*) = ${RequiredKeys.length}
    ON CONFLICT ("TenantId", "SubjectId", "Key") DO NOTHING`)
}

export const ActivationByCohort = (From: string, To: string) => Db.execute<{ Week: string; Signups: number; Activated: number }>(sql`
  SELECT date_trunc('week', (T."CreatedAt" AT TIME ZONE 'Africa/Cairo'))::date AS "Week",
         count(*)::int AS "Signups",
         (count(A."ReachedAt") FILTER (WHERE A."ReachedAt" < T."CreatedAt" + interval '14 days'))::int AS "Activated"
  FROM "Tenants" T
  LEFT JOIN "ActivationEvents" A ON A."TenantId" = T."Id" AND A."SubjectId" = T."Id" AND A."Key" = 'Activated'
  WHERE T."IsInternal" = false AND T."CreatedAt" >= ((${From}::date)::timestamp AT TIME ZONE 'Africa/Cairo') AND T."CreatedAt" < ((${To}::date)::timestamp AT TIME ZONE 'Africa/Cairo')
  GROUP BY 1 ORDER BY 1`)
```

Tenant-level milestones use the tenant id as `SubjectId`. `date_trunc('week', …)` starts weeks on Monday; an owner who reports Saturday-to-Friday weeks shifts the date before truncating. The cohort query is a platform-staff report across tenants (no tenant filter by design, staff-only route); tenant-facing views add `T."Id" = $tenant`; `From` and `To` are validated dates at most 366 days apart. The milestone and `Activated` statements were run on PostgreSQL 16 with two concurrent transactions recording the last two milestones: without the advisory lock no `Activated` row appeared, with it exactly one.

## Verify

- [ ] `[M]` Loading sample data or importing invoices ticks nothing.
- [ ] `[M]` Sending a real invoice ticks "first invoice sent" without a page reload trick; deleting it keeps the tick.
- [ ] `[S]` Two parallel first invoices leave one row with the earlier time.
- [ ] `[S]` `Activated` appears exactly when the last required milestone is reached, and only once.
- [ ] `[S]` Cohort weeks are computed in Cairo time with `TZ=UTC` on the runner.
- [ ] `[A]` A cashier's checklist shows only cashier milestones.

## Pitfalls

- **Ticking checklist items on click** → "activated" accounts that never did anything → business facts only.
- **Counting sample or imported data** → activation looks great and nudges stop → source and actor checks.
- **Recomputing activation from current data** → deleting records "de-activates" old accounts and history shifts → stored first-time rows.
- **Open-ended activation window** → old cohorts keep rising, weeks are not comparable → fixed window from signup.

## Related

`frontend/onboarding-tours.md` · `domains/saas/tenant-onboarding.md` · `domains/growth/lifecycle-messaging.md` · `domains/growth/utm-attribution.md` · `backend/reporting/funnels.md` · `backend/data/time-zones.md`
