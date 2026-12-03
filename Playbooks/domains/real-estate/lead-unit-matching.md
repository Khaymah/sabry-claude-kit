# Lead–unit matching

- **Situation:** a real-estate sales team matches buyer leads to available units: budget (total price, or down payment and monthly capacity), location or project, unit type, bedrooms, area, delivery date, finishing; suggesting units to the agent and sending them to the buyer, and alerting agents when a matching unit becomes available again (cancellation, release, new phase); "العميل ميزانيته ٢ مليون مقدم ٣٠٠ الف", "في وحدة رجعت تناسب عملاء عندنا؟".
- **Skip when:** a public portal search where buyers filter listings themselves (`domains/real-estate/property-listings.md`); leads, stages and assignment themselves are `domains/crm/leads-pipeline.md`.
- **Decision:** a lead's requirements are typed, versioned columns (never free text at match time), and matching is one indexed SQL query over units that are free right now and visible to the agent, with affordability computed in integers against the project's active plan templates (down payment and monthly equivalent both within the lead's capacity); suggestions sent are rows unique per lead and unit with the price and plan snapshotted, and reverse matching runs from the unit-availability event into one digest per agent, never one message per unit. Weights, stretch margins, digest timing and codes the owner states win over these defaults; integer money, availability read live, the agent's scope and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Agents filter available units by budget and project for a lead |
| Standard | Typed lead criteria, affordability by plan template, suggestion history, reverse-match alerts |
| Advanced | Launch-day digests at scale, broker portals, ranking tuned from conversion data |

## Rules

### Minimum — always, never cut

- `LeadCriteria (TenantId, LeadId, Version, ProjectIds uuid[], AreaIds uuid[], UnitTypes text[], BedroomsMin, BedroomsMax, AreaMinM2x100, AreaMaxM2x100, BudgetMinMinor, BudgetMaxMinor, MaxDownPaymentMinor, MaxMonthlyMinor, DeliveryBy date, IsActive)`; an unset bound is stored as the widest value (`BedroomsMin 0`, `BedroomsMax 99`), never NULL, because `BETWEEN NULL` matches nothing; one active version per lead (partial unique index on `(TenantId, LeadId) WHERE "IsActive"`).
- Budgets are parsed at the edge into piasters (`"٢٫٥ مليون"` → `250000000`, `"300 الف"` → `30000000`) with Arabic-Indic digits and the words مليون / الف handled; min ≤ max, at most 15 digits, else `400 VALIDATION_FAILED` (`backend/data/money.md`). Locations are chosen ids; typed place names are folded with `NameKeyV2` only to suggest ids (`domains/egypt/arabic-text-search.md`).
- A match lists only units free at query time (`Available`, or `Held` with an expired hold, as in `domains/real-estate/units-inventory.md`) and visible to the agent (a broker sees only units released to his brokerage); a held, reserved or unreleased unit is never returned, not even greyed out.
- Every query filters `TenantId`; an agent matches only leads he may see (`backend/auth/scoped-access.md`); another agent's lead id is `404 LEAD_NOT_FOUND`.
- Results are paginated (at most 50 per page) and sorted by a deterministic score, then unit id.

### Standard — adds

- Affordability per unit: for each active plan template of the unit's project (`domains/real-estate/payment-plans.md`), `Down = Price × DownPaymentBps ÷ 10000` and `Monthly = ⌈(Price − Down − Price × DeliveryBps ÷ 10000) ÷ (Years × 12)⌉` (rounded up: the remainder lands on an installment, and a quarterly plan is compared by this monthly equivalent); only the current version of each template counts (`EffectiveFrom ≤ now`, no newer effective version of the same name); the unit fits when some template has both within the lead's capacities, and the match shows the template with the lowest monthly. A stretch view (owner's margin, default 15% over) is a separate toggle, marked as such.
- Suggestions sent are `LeadUnitSuggestions (TenantId, LeadId, UnitId, PriceMinor, PlanTemplateId, PriceListId, Channel, SentAt)`, unique `(TenantId, LeadId, UnitId)`: the same unit is not sent twice; the message states the price date and "subject to availability".
- Opening a suggestion link reads the unit live: a unit that has since been held or sold shows as unavailable with similar matches, never the old status.
- Messages to buyers go only with recorded consent and the channel's rules (`domains/messaging/whatsapp.md`); the default reverse-match recipient is the assigned agent, not the buyer.
- Reverse matching: a unit becoming free writes an outbox row in the same transaction (`architecture/events-side-effects.md`); the handler finds active criteria whose ranges contain the unit and queues `MatchAlerts (TenantId, LeadId, UnitId)` unique on `(TenantId, LeadId, UnitId)`; a scheduled job sends one digest per agent (default hourly, quiet hours respected).

### Advanced — adds

- Ranking weights are tuned from which suggestions led to holds and reservations; the formula version is stored with each suggestion.
- Matching across developers on one platform respects each developer's release rules per brokerage.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Budget typed `"٢٫٥ مليون"`, down payment `"300 الف"` | `BudgetMaxMinor 250000000`, `MaxDownPaymentMinor 30000000` |
| Unit 6,000,000.00; templates 10% down/8 years and 5% down/10 years, no delivery payment; lead allows 500,000.00 down and 40,000.00 monthly | 10%: down 600,000.00 too high; 5%: down 300,000.00 but monthly 47,500.00 too high: no match, and not in the 15% stretch view either (47,500.00 > 46,000.00) |
| Budget min 3,000,000 and max 2,000,000 | `400 VALIDATION_FAILED` |
| Unit suggested yesterday, held by another agent today | Link shows it unavailable with fresh matches; nothing about the other agent |
| Price list raised after the suggestion | The suggestion keeps its snapshot labelled with its date; a hold uses the current list |
| Unit not released to broker B's brokerage | Never in B's matches or alerts |
| Agent requests matches for a colleague's lead | `404 LEAD_NOT_FOUND` |
| The same unit sent to the same lead twice | Unique `(TenantId, LeadId, UnitId)`: second send, even in parallel, hits `23505` (read with `PgCode` (`backend/data/advisory-locks.md`)) and returns `409 ALREADY_SUGGESTED` |
| Launch releases 1,000 units at once | Alerts queued per lead and unit; each agent gets one digest, not 1,000 messages |
| Data at 100×: 50,000 units, 200,000 active leads | Forward match on index `(TenantId, Status, ProjectId, PriceMinor)` with `LIMIT 50`; reverse match on `(TenantId, BudgetMinMinor, BudgetMaxMinor) WHERE "IsActive"` and pages leads 1,000 at a time |
| Twice / parallel: the availability event delivered twice | Unique `(TenantId, LeadId, UnitId)` on alerts: one alert |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function MatchUnits(TenantId: string, C: TLeadCriteria, BrokerageId: string | null, AfterUnitId: string | null) {
  const ProjectIds = `{${C.ProjectIds.join(",")}}`
  const Result = await db.execute<{ Id: string; Code: string; PriceMinor: string; PlanTemplateId: string; DownMinor: string; MonthlyMinor: string }>(sql`
    SELECT U."Id", U."Code", U."PriceMinor", F."Id" AS "PlanTemplateId", F."DownMinor", F."MonthlyMinor"
    FROM "Units" U
    CROSS JOIN LATERAL (
      SELECT T."Id", X."DownMinor", X."MonthlyMinor"
      FROM "PlanTemplates" T
      CROSS JOIN LATERAL (SELECT U."PriceMinor" * T."DownPaymentBps" / 10000 AS "DownMinor", T."Years" * 12 AS "Months") D
      CROSS JOIN LATERAL (SELECT D."DownMinor", (U."PriceMinor" - D."DownMinor" - U."PriceMinor" * T."DeliveryBps" / 10000 + D."Months" - 1) / D."Months" AS "MonthlyMinor") X
      WHERE T."TenantId" = U."TenantId" AND T."ProjectId" = U."ProjectId" AND T."EffectiveFrom" <= now() AND T."RetiredAt" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "PlanTemplates" N WHERE N."TenantId" = T."TenantId" AND N."ProjectId" = T."ProjectId" AND N."Name" = T."Name" AND N."Version" > T."Version" AND N."EffectiveFrom" <= now())
        AND X."DownMinor" <= ${C.MaxDownPaymentMinor} AND X."MonthlyMinor" <= ${C.MaxMonthlyMinor}
      ORDER BY X."MonthlyMinor", T."Id" LIMIT 1
    ) F
    WHERE U."TenantId" = ${TenantId}
      AND (U."Status" = 'Available' OR (U."Status" = 'Held' AND U."HoldExpiresAt" < now()))
      AND U."ProjectId" = ANY(${ProjectIds}::uuid[])
      AND U."PriceMinor" BETWEEN ${C.BudgetMinMinor} AND ${C.BudgetMaxMinor}
      AND U."Bedrooms" BETWEEN ${C.BedroomsMin} AND ${C.BedroomsMax}
      AND (${BrokerageId}::uuid IS NULL OR EXISTS (SELECT 1 FROM "UnitReleases" R WHERE R."TenantId" = U."TenantId" AND R."UnitId" = U."Id" AND R."BrokerageId" = ${BrokerageId}::uuid))
      AND (${AfterUnitId}::uuid IS NULL OR U."Id" > ${AfterUnitId}::uuid)
    ORDER BY U."Id" LIMIT 50`)
  return Result.rows
}
```

`C.ProjectIds` (1 to 50 ids, each validated as a UUID at the edge) goes in as one Postgres array literal parameter, because a JS array interpolated into `sql` expands to `($1, $2)`; with Drizzle's query builder use `inArray`. `U."ProjectId"` is the project id kept on the unit from its building. The page orders by id for keyset paging; a scored order adds the score before the id. A template's older version (same `Name`, lower `Version`) is ignored once a newer one is in effect. Sums come back as strings and become `BigInt` in the response mapper.

## Verify

- [ ] `[M]` A held, reserved or unreleased unit never appears in any match, for any role.
- [ ] `[M]` A lead id of another agent or tenant returns `404`.
- [ ] `[S]` The 6,000,000.00 example above returns no match and no stretch match; raising monthly capacity to 47,500.00 returns the 5% template.
- [ ] `[S]` The availability event delivered twice creates one alert.
- [ ] `[A]` 1,000 released units produce one digest per affected agent.

## Pitfalls

- **Matching on the lead's free-text notes** → "التجمع" misses "القاهرة الجديدة" units → typed area ids.
- **Budget checked against price only** → buyers shown units whose down payment they cannot pay → plan-template affordability.
- **Caching match results** → sold units offered to buyers → availability read live.

## Related

`domains/real-estate/units-inventory.md` · `domains/real-estate/payment-plans.md` · `domains/crm/leads-pipeline.md` · `domains/messaging/whatsapp.md` · `architecture/events-side-effects.md` · `backend/auth/scoped-access.md` · `domains/egypt/arabic-text-search.md`