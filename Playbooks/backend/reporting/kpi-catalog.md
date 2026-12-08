# KPI catalog and targets

- **Situation:** "a list of our KPIs with their definitions", "what exactly is an active customer", targets per KPI per month or branch, red/amber/green status, "is a higher number good or bad here", the same KPI named differently on three screens, month-to-date against a monthly target.
- **Skip when:** a handful of tiles whose definitions already sit in the metric module (`backend/reporting/report-definitions.md`) and no targets; per-sales-rep targets and commission credit (`domains/crm/sales-targets.md`).
- **Decision:** KPIs live in one code-reviewed catalog (key, version, metric reference, unit, direction, grain, additivity, allowed dimensions, owner, Arabic and English definition), served read-only by an endpoint the UI uses for labels and formatting; targets are tenant data rows per KPI, scope and period, and status (on track, at risk, off track) is computed on the server from the catalog's direction and a stated pro-rating rule. Thresholds, units and codes are defaults when the project has none; one definition per key, tenant filter on targets and validation of target values are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A dozen KPIs with definitions and one monthly target each |
| Standard | Targets per branch, pro-rated month-to-date status, versions, owners, catalog endpoint |
| Advanced | Seasonal target profiles, lineage, deprecations across many screens |

## Rules

### Minimum — always, never cut

- One catalog module (`Reports/KpiCatalog.ts`); every tile, report, alert and export takes a KPI by key from it. Definitions are code (they are SQL), never rows a tenant edits.
- Each entry references a metric from the metric module, never its own query.
- `Unit` is one of `MoneyMinor`, `Count`, `Bps` (percent as basis points), `Seconds`; the frontend formats by unit, so no screen divides by 100 on its own.
- `Direction` is `HigherIsBetter`, `LowerIsBetter` or `Neutral`; status and arrow colours come from it, never from the sign of the change alone. A `Neutral` KPI gets no on-track colour.
- `Additivity` is `Additive` (sales, orders) or `NonAdditive` (conversion %, unique customers, average order value): a non-additive KPI is never summed across branches or days; the company figure is its own query (ratio of sums, own distinct count).
- Targets: `KpiTargets (TenantId, KpiKey, BranchId NULL, PeriodGrain, PeriodStart date, TargetValue bigint, Version)` unique on `(TenantId, KpiKey, BranchId, PeriodGrain, PeriodStart)` `NULLS NOT DISTINCT` (PG15+), where `BranchId NULL` is the company target.
- No target → status `NoTarget`; a missing target is never 0.
- Target values are validated at the edge for the KPI's unit: money via `ToMinor` (`backend/data/money.md`), `Bps` 0–1,000,000, counts non-negative with at most 15 digits → otherwise `400 VALIDATION_FAILED`.
- A dimension outside `AllowedDimensions` → `400 VALIDATION_FAILED`; an unknown key → `404 KPI_NOT_FOUND`.

### Standard — adds

- Month-to-date status compares the actual with the target pro-rated by elapsed local days (default: calendar days; the owner may choose working days from the tenant calendar), and the response names the method.
- Status thresholds per KPI (default: on track ≥ 100% of the pro-rated target, at risk ≥ 90%, else off track; mirrored for `LowerIsBetter`).
- The company target is its own row; it is never assumed to be the sum of branch targets unless the owner says so, and the screen shows both when they differ.
- A changed formula is a new `Version`; targets set under the old version stay attached to it, and the KPI shows "definition changed on <date>".
- `GET /kpis` returns key, names, definitions, unit, direction and allowed dimensions; cached per deploy.
- Setting targets needs `Kpis.SetTargets`, uses `Version` for edits (`409 EDIT_CONFLICT`, `backend/data/concurrency.md`) and is audited.

### Advanced — adds

- Seasonal profiles: a monthly target spread by weights per day (Ramadan, Eid, Black Friday) instead of flat days, from a dated table the owner maintains.
- Deprecation: `ReplacedBy` on an entry; screens still using the old key are listed by a check in CI.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 10 December 10:00, monthly sales target 300,000 EGP, 31-day month | Pro-rated target uses elapsed local time (9 days and 10 hours of 31); status from actual against that |
| `LowerIsBetter` refund rate with target 200 bps, actual 150 bps | On track (lower than target); green, even though the arrow points down |
| Target 0 for "complaints" (`LowerIsBetter`) | Achievement % not computed (no division by zero); actual 0 → on track, actual > 0 → off track |
| Branch targets 100k + 120k, company target 250k | Company status uses 250k; the screen shows both figures |
| Conversion % for the company | Company conversions ÷ company visitors from its own query, never the average of branch percentages |
| Two admins set the March target for one branch at once | The unique key lets one insert win; the second edit with an old `Version` → `409 EDIT_CONFLICT` |
| Target `"1,000,000.50"` EGP, `"-5"` or a 30-digit number | Parsed to `100000050` minor units; the other two → `400 VALIDATION_FAILED` |
| Target set with another tenant's `BranchId` | `404 BRANCH_NOT_FOUND`; nothing written |
| Old rows: targets entered before the KPI's formula changed | Stay on the old version and are shown with "set under v1" |
| Data at 100×: 60 KPIs × 200 branches × 24 months of targets | The dashboard reads one period's targets with one query on the unique index, not one per tile |
| Twice / parallel: the same target form submitted twice | Upsert on the unique key with the same `Version`: the second is a no-op or `409`, never a duplicate row |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const KpiCatalog = {
  NetSales: { Version: 1, Metric: NetSales, Unit: "MoneyMinor", Direction: "HigherIsBetter", Additivity: "Additive", AllowedDimensions: ["Branch", "Channel"], Owner: "Finance", NameAr: "صافي المبيعات", DefinitionEn: "Paid orders minus refunds on the refund date, excluding VAT" },
  RefundRate: { Version: 2, Metric: RefundRate, Unit: "Bps", Direction: "LowerIsBetter", Additivity: "NonAdditive", AllowedDimensions: ["Branch"], Owner: "Operations", NameAr: "نسبة المرتجعات", DefinitionEn: "Refunded amount divided by paid amount in the period" },
} as const satisfies Record<string, TKpiDef>

export function KpiStatus(Def: TKpiDef, Actual: bigint, Target: bigint | null, ElapsedRatioPpm: bigint) {
  if (Target === null) return { Status: "NoTarget" as const }
  if (Def.Direction === "Neutral") return { Status: "Neutral" as const }
  const Due = Def.Additivity === "Additive" ? (Target * ElapsedRatioPpm + 500_000n) / 1_000_000n : Target
  if (Due === 0n) return { Status: (Def.Direction === "LowerIsBetter" ? Actual <= 0n : Actual >= 0n) ? "OnTrack" as const : "OffTrack" as const, Due }
  const AchievedBps = Def.Direction === "LowerIsBetter" ? (Due * 10_000n) / (Actual === 0n ? 1n : Actual) : (Actual * 10_000n) / Due
  const Status = AchievedBps >= 10_000n ? "OnTrack" : AchievedBps >= 9_000n ? "AtRisk" : "OffTrack"
  return { Status, Due, AchievedBps }
}

export async function KpiTargetsFor(TenantId: string, Keys: string[], PeriodStart: string, BranchIds: string[]) {
  return db.select({ KpiKey: KpiTargets.KpiKey, BranchId: KpiTargets.BranchId, TargetValue: KpiTargets.TargetValue })
    .from(KpiTargets)
    .where(and(eq(KpiTargets.TenantId, TenantId), inArray(KpiTargets.KpiKey, Keys), eq(KpiTargets.PeriodGrain, "Month"), eq(KpiTargets.PeriodStart, PeriodStart),
      or(isNull(KpiTargets.BranchId), inArray(KpiTargets.BranchId, BranchIds))))
}
```

`ElapsedRatioPpm` is elapsed local time over the period length in parts per million, computed once per request from `DayBounds` of the period's first and last day in the tenant zone. Additive KPIs are pro-rated; ratio KPIs compare with the full target, because a rate does not accumulate. `inArray` with an empty `BranchIds` list yields no branch rows, leaving only the company target.

Other stacks: dbt's semantic layer or a BI tool's metrics layer can hold the same catalog; the app then reads definitions from it rather than keeping two.

## Verify

- [ ] `[M]` `grep` finds no KPI label or unit formatting outside the catalog and the formatter.
- [ ] `[M]` A KPI with no target shows `NoTarget`, not 0% or red.
- [ ] `[M]` Company conversion equals company conversions ÷ company visitors.
- [ ] `[S]` On the 10th of a 31-day month the pro-rated target is about 30.4% of the month at 10:00.
- [ ] `[S]` Saving a target with a stale `Version` returns `409`.
- [ ] `[A]` A Ramadan-weighted profile shifts the expected month-to-date value accordingly.

## Pitfalls

- **Status from the sign of the change** → a falling refund rate shown red → `Direction`.
- **Summing branch conversion rates** → 240% company conversion → `Additivity` and its own query.
- **Missing target treated as 0** → every new KPI shows "100% achieved" → `NoTarget`.
- **Comparing month-to-date with the whole month's target** → every morning looks off track → pro-rating.

## Related

`backend/reporting/report-definitions.md` · `backend/reporting/dashboards-kpis.md` · `backend/reporting/period-comparisons.md` · `backend/reporting/metric-anomaly-alerts.md` · `domains/crm/sales-targets.md` · `backend/data/money.md`
