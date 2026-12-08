# MRR, churn and revenue reports

- **Situation:** the SaaS owner asks "what is our MRR", ARR, new vs expansion vs churned MRR this month, logo and revenue churn rates, net revenue retention, "الايراد الشهري المتكرر", "MRR in the dashboard doesn't match the invoices", annual plans counted as one big month, USD customers mixed with EGP.
- **Skip when:** recognised revenue for the books (`domains/accounting/deferred-revenue-recognition.md`); cash received (`domains/accounting/accounts-receivable.md`); customer cohorts and retention curves in general (`backend/reporting/cohorts-metrics.md`); a billing provider's analytics (Stripe, ChartMogul) is the agreed source.
- **Decision:** MRR is a rate, not revenue: an idempotent month-end job stores one `MrrSnapshots` row per counted subscription and month (normalised monthly price after recurring discounts, excluding VAT, one-off fees and usage, in the subscription's currency), and the movements (new, expansion, contraction, churn, reactivation) are computed only as differences between two snapshots per customer, so opening + movements = closing always holds; MRR, recognised revenue and cash are three numbers from three sources and are never mixed on one line. Which statuses count, discount treatment, the reporting-currency rule and the reactivation window are the owner's metric definitions (`backend/reporting/kpi-catalog.md`); snapshot-based movements and published months staying fixed are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | MRR today, computed from active subscriptions, one currency |
| Standard | Monthly snapshots, movement breakdown, churn and retention rates, published monthly figures |
| Advanced | Several currencies with an FX-effect line, segments and plans, board pack, data warehouse |

## Rules

### Minimum — always, never cut

- Monthly amount = `PriceMinor × (10,000 − RecurringDiscountBps) ÷ (10,000 × IntervalMonths)`, half-up, from the subscription's stored price (`domains/billing/subscriptions.md`), never the plan's list price.
- Excluded: VAT, setup and one-off fees, usage and overage (unless the owner counts committed minimums), credits applied, refunds.
- Counted by default: `active` and `past_due` at the month's end instant in Africa/Cairo (`DayBounds`, `backend/data/time-zones.md`); `trialing`, `suspended`, `canceled` and test tenants (`IsTest`) are not. A subscription with `CancelAtPeriodEnd` counts until its period ends.
- Never add currencies: every figure is per currency unless converted by the stated rule below.
- Reports are read with the operator's permission (`backend/reporting/report-permissions.md`); a tenant-facing billing report filters by `TenantId`, and another tenant's id → `404`.

### Standard — adds

- `MrrSnapshots (TenantId, SubscriptionId, CustomerId, Month date, Currency, MrrMinor, PlanId)`, unique `(TenantId, SubscriptionId, Month)`, written by one `INSERT … SELECT … ON CONFLICT DO UPDATE` per month under an advisory lock. A late run reads statuses as of the month end from the subscription status history, not today's status.
- Movements per customer and currency between month M−1 and M: from 0 to positive = `New` (or `Reactivation` if the customer had MRR in any earlier month), positive to 0 = `Churn`, up = `Expansion`, down = `Contraction`. An upgrade and downgrade inside one month net out.
- Rates in basis points from integers: revenue churn = (churn + contraction) × 10,000 ÷ opening MRR; net revenue retention = (opening + expansion − contraction − churn) × 10,000 ÷ opening; logo churn = churned customers × 10,000 ÷ opening customers. Opening 0 → shown as "n/a", never a division error.
- Only the open month is recomputed; a month published to the owner or a board pack is frozen as a report snapshot, and a later correction is a new revision with a reason (`backend/reporting/report-snapshots.md`).
- ARR is displayed as MRR × 12 and labelled as such; it is never stored as a separate truth.
- A reconciliation line shows MRR beside invoiced recurring net for the month; differences come from annual plans, proration and credits and are explained, not forced to zero.

### Advanced — adds

- Reporting currency: both months converted at the current month's stored rate (`ExchangeRates`, `domains/accounting/multi-currency.md`), and the change of the opening figure caused by the rate is shown as its own "FX effect" line, never as expansion or churn.
- Segments (plan, governorate, sales channel) come from the snapshot row's stored attributes at that month, so moving a customer later does not rewrite history.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Annual plan 10,000.00 | MRR 833.33; twelve months of MRR sum to 9,999.96 and that is expected, because MRR is a rate |
| Quarterly 3,000.00 with a permanent 10% recurring discount | MRR 900.00 |
| 100% coupon for three months | MRR 0 during the coupon; the first paid month counts as `New` (or the owner's "expansion" rule) |
| Customer cancels at period end on 20 March | Counted in the February snapshot and not in March's (period ended before the Cairo month end): `Churn` in March |
| Customer suspended in March, pays and returns in May | `Churn` in March, `Reactivation` in May, not `New` |
| Upgrade on 5 March, downgrade back on 25 March | No movement in March |
| Support backdates a cancellation into a published month | The published month stays; the open month shows the correction, and a revision is recorded if the owner republishes |
| Snapshot job missed the end of February, runs on 3 March | February is built from status history as of 28 Feb 23:59:59 Cairo; March is unaffected |
| Subscriptions created before `IntervalMonths` existed | Backfilled from the plan's billing interval; rows with no interval are listed and excluded until fixed |
| Tenant-facing report asked for another tenant's id | `404`; nothing returned |
| Data at 100×: 1M subscriptions, 36 months of history | One `INSERT … SELECT` per month; movements are one grouped query on `MrrSnapshots (TenantId, Month, CustomerId)`; no per-subscription loop in the app |
| Twice / parallel: the snapshot job runs twice for one month | Advisory lock plus unique `(TenantId, SubscriptionId, Month)` with `DO UPDATE`: the same figures, no double counting |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const MonthlyMrr = (PriceMinor: bigint, IntervalMonths: bigint, RecurringDiscountBps: bigint) =>
  (PriceMinor * (10_000n - RecurringDiscountBps) * 2n + 10_000n * IntervalMonths) / (20_000n * IntervalMonths)

export async function MrrMovements(Tx: TTx, TenantId: string, PrevMonth: string, Month: string) {
  return Tx.execute<{ Kind: string; Currency: string; Customers: number; DeltaMinor: string }>(sql`
    WITH P AS (SELECT "CustomerId", "Currency", SUM("MrrMinor") AS "Mrr" FROM "MrrSnapshots"
               WHERE "TenantId" = ${TenantId} AND "Month" = ${PrevMonth}::date GROUP BY 1, 2),
         C AS (SELECT "CustomerId", "Currency", SUM("MrrMinor") AS "Mrr" FROM "MrrSnapshots"
               WHERE "TenantId" = ${TenantId} AND "Month" = ${Month}::date GROUP BY 1, 2),
         J AS (SELECT COALESCE(P."CustomerId", C."CustomerId") AS "CustomerId", COALESCE(P."Currency", C."Currency") AS "Currency",
                      COALESCE(P."Mrr", 0) AS "Before", COALESCE(C."Mrr", 0) AS "After"
               FROM P FULL JOIN C ON C."CustomerId" = P."CustomerId" AND C."Currency" = P."Currency")
    SELECT CASE
             WHEN J."Before" = 0 AND EXISTS (SELECT 1 FROM "MrrSnapshots" E WHERE E."TenantId" = ${TenantId}
               AND E."CustomerId" = J."CustomerId" AND E."Currency" = J."Currency" AND E."Month" < ${PrevMonth}::date AND E."MrrMinor" > 0) THEN 'Reactivation'
             WHEN J."Before" = 0 THEN 'New'
             WHEN J."After" = 0 THEN 'Churn'
             WHEN J."After" > J."Before" THEN 'Expansion'
             ELSE 'Contraction' END AS "Kind",
           J."Currency", count(*)::int AS "Customers", SUM(J."After" - J."Before")::text AS "DeltaMinor"
    FROM J WHERE J."Before" <> J."After"
    GROUP BY 1, 2`)
}
```

The `EXISTS` uses index `MrrSnapshots (TenantId, CustomerId, Month)`. Opening (sum of `P`) plus all `DeltaMinor` equals closing (sum of `C`) per currency; the report asserts it before showing figures. Amounts leave as strings (`backend/data/money.md`).

## Verify

- [ ] `[M]` 10,000.00 a year gives 833.33; 3,000.00 a quarter with 10% off gives 900.00.
- [ ] `[S]` For a seeded month, opening + movements = closing per currency.
- [ ] `[S]` A customer churned in March and back in May shows `Reactivation`, not `New`.
- [ ] `[S]` Running the snapshot job twice leaves identical rows.
- [ ] `[A]` A rate change alone produces only an "FX effect" line, no expansion or churn.

## Pitfalls

- **MRR summed from invoices of the month** → annual plans spike one month and vanish → normalise the subscription price.
- **Movements derived from status-change events** → missed events break opening + movements = closing → differences of snapshots.
- **Today's status used for last month** → history changes every day → snapshot at month end, or status history when late.
- **Converting all currencies at today's rate** → a devaluation looks like churn → FX effect line.

## Related

`domains/billing/subscriptions.md` · `domains/accounting/deferred-revenue-recognition.md` · `backend/reporting/cohorts-metrics.md` · `backend/reporting/report-snapshots.md` · `backend/reporting/kpi-catalog.md` · `domains/billing/multi-currency-billing.md`
