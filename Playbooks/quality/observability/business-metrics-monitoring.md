# Business health signals for operators

- **Situation:** the server is green but nobody could pay for three hours, OTPs "sent" but never verified, the payment gateway stopped calling our webhook after a key rotation, orders stuck in "pending payment", "the error rate is zero, so why are sales zero?", card testing hidden in failed payments, which business numbers the developer on duty should watch.
- **Skip when:** the owner wants alerts on his own sales per branch or tenant (seasonal drops, Eid, Fridays): `backend/reporting/metric-anomaly-alerts.md`. KPI tiles for the business: `backend/reporting/dashboards-kpis.md`. A system with no money or messaging flow.
- **Decision:** the operator watches a few platform-wide **flow ratios and stuck counts** read from the business tables themselves (payment success ratio per provider, webhook arrivals against payment attempts, OTP verified against sent, records stuck in an intermediate status past their deadline), each compared with the same flow's own recent ratio and evaluated only above a minimum volume; they are symptoms users feel even when every request returns `200`, so they page like an outage. Signals, windows and thresholds are defaults when the project has none; labels from closed sets only, no tenant or customer data in any alert, and read-only queries on an index are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Online payments or OTP login: one "no successful payment / OTP verification in N minutes while attempts continue" check |
| Standard | Several providers or methods: success ratio per provider, webhook silence, stuck-status counts, one alert channel |
| Advanced | Prometheus in place, high volume: gauges per flow, ratio against the 7-day same-hour ratio, dashboards beside RED |

## Rules

### Minimum — always, never cut

- The pair check: attempts happened (≥ 10 in 30 minutes) and zero succeeded → page. It catches the commonest silent outage (gateway down, wrong live key, webhook URL changed) with no baseline at all.
- Signals are computed from business rows (`PaymentAttempts`, `ProcessedWebhooks`, OTP rows), never from logs or client events: the table is what the customer's money and access depend on.
- Every query is a grouped read over a recent index range (`CreatedAt` in the last window), runs on the reporting role with `statement_timeout`, and never locks or writes business rows.
- Alert text: flow, provider or method, counts, ratio, window and a runbook link; never a tenant name, customer name, phone, card digits or order id list.

### Standard — adds

- Success ratio per provider and method over 30 minutes (`Paid ÷ (Paid + Failed)` of attempts that reached a final state); alert when it falls below half of the same provider's 7-day ratio with at least 20 final attempts.
- Webhook silence: payment attempts sent to a provider in the last 30 minutes ≥ 20 and zero `ProcessedWebhooks` from it → alert; usually a rotated secret, a changed callback URL or a firewall rule (`security/incoming-webhook-verification.md`).
- Stuck counts with a deadline per status: attempts `Pending` older than 30 minutes, orders paid without an invoice after 10 minutes, refunds `Requested` older than a day; alert above a small count, and the reconcilers in `quality/reliability/data-integrity-reconcilers.md` list the ids for staff.
- OTP: verified ÷ sent per channel (SMS, WhatsApp) over 1 hour; a fall below half of the 7-day ratio means delivery broke even though the provider answered `200` (`domains/messaging/sms.md`).
- Dimensions are closed sets chosen by the server (provider, method, channel); anything else is drill-down SQL for staff.

### Advanced — adds

- Each signal is a Prometheus gauge (`business_success_ratio{flow,provider}`, `business_attempts{flow,provider}`, `business_stuck{kind}`) updated by one job every minute, shown on the operator dashboard next to RED (`quality/observability/ops-dashboards.md`).
- Baselines use the same hour over the previous 7 days, precomputed hourly, so the minute job reads only the last 30 minutes.
- Signals enter the SLO report as business SLIs where the contract talks about payments, not requests (`quality/observability/slo-error-budgets.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Gateway returns `200` but every payment is declined after a live-key mix-up | Success ratio for that provider falls to 0 with 40 attempts: page within the window; the request error rate stays at zero, which is why this signal exists |
| Gateway rotated the HMAC secret; callbacks now fail our signature check | Webhook silence alert (attempts sent, no recorded webhooks); the `401`s in the logs confirm the cause |
| 3 a.m., 2 attempts in 30 minutes, both failed | Below the 10/20 volume floor: no page; the morning review sees it |
| Attacker runs card testing: 600 small payment attempts, 95% declined | Ratio falls and attempts spike together; the alert links the fraud runbook (`domains/fintech/fraud-velocity-rules.md`, `security/payment-tampering.md`); counts only, no card data |
| One tenant's broken integration fails all its own payments | Platform ratio dips but may stay above half; tenant-level alerts are the owner's (`backend/reporting/metric-anomaly-alerts.md`); staff drill down by tenant only in the admin console |
| SMS provider says "sent" for every OTP; verifications drop to 5% | OTP verify ratio below half of its baseline alerts; the SMS kill switch and second provider follow the runbook (`backend/reliability/kill-switches.md`) |
| Payment provider maintenance announced for Friday 02:00–04:00 Cairo | The alert is silenced for that provider in that window; the stuck-count check still runs after it ends |
| Data at 100×: 50,000 payment attempts per hour | The minute job reads 30 minutes through an index on `("CreatedAt")` on both `PaymentAttempts` and `ProcessedWebhooks` (about 25,000 rows, one range scan each); the 7-day ratio comes from an hourly rollup, never a 7-day scan per minute |
| Twice / parallel: the job runs on every app instance | It is a single-runner job (`backend/reliability/single-runner-leader.md`) or its gauges are read with `max`; values are idempotent snapshots, never counters added twice |
| Signal query slow while the database is overloaded | `statement_timeout` (5 s) cancels it; the gauge is left stale with its timestamp and a "signal stale" warning, never zero |

## Example — Standard, Bun + Drizzle

```ts
type TFlowRow = { Provider: string; Paid: number; Failed: number; Pending: number; Webhooks: number }

export async function ReadPaymentSignals(WindowMinutes = 30) {
  return ReportDb.execute<TFlowRow>(sql`
    WITH Attempts AS (
      SELECT "Provider",
        count(*) FILTER (WHERE "Status" = 'Paid')::int AS "Paid",
        count(*) FILTER (WHERE "Status" = 'Failed')::int AS "Failed",
        count(*) FILTER (WHERE "Status" = 'Pending')::int AS "Pending"
      FROM "PaymentAttempts"
      WHERE "CreatedAt" >= now() - make_interval(mins => ${WindowMinutes})
      GROUP BY "Provider"),
    Hooks AS (
      SELECT "Provider", count(*)::int AS "Webhooks" FROM "ProcessedWebhooks"
      WHERE "CreatedAt" >= now() - make_interval(mins => ${WindowMinutes})
      GROUP BY "Provider")
    SELECT A."Provider", A."Paid", A."Failed", A."Pending", coalesce(H."Webhooks", 0)::int AS "Webhooks"
    FROM Attempts A LEFT JOIN Hooks H ON H."Provider" = A."Provider"`)
}

export function JudgeProvider(R: TFlowRow, Baseline: number | undefined) {
  const Final = R.Paid + R.Failed
  const Total = Final + R.Pending
  if (Total >= 10 && R.Paid === 0 && R.Webhooks === 0) return "NoPaymentsNoWebhooks"
  if (Total >= 10 && R.Paid === 0) return "NoPayments"
  if (Total >= 20 && R.Webhooks === 0) return "WebhooksSilent"
  if (Final >= 20 && Baseline !== undefined && R.Paid / Final < Baseline / 2) return "SuccessRatioLow"
  return "Ok"
}
```

`ReportDb` is the read-only reporting connection with `statement_timeout = '5s'`. `Provider` is a closed set from the adapter registry (`backend/reliability/outbound-calls.md`); add the column to `PaymentAttempts` if the table lacks it. A job runs this every minute, opens or resolves one incident per `(Signal, Provider)` through a partial unique index on open incidents (the same pattern as `AlertIncidents` in `backend/reporting/metric-anomaly-alerts.md`), and notifies once on open and once on resolve. `JudgeProvider` is pure, so each branch gets a unit test.

Other stacks: the same SQL feeds a Grafana panel directly from a read-only datasource at Standard; Datadog or New Relic custom metrics replace the gauges if the project already pays for them.

## Verify

- [ ] `[M]` Staging with a wrong gateway key: 10 failed attempts in 30 minutes raise the page.
- [ ] `[S]` Changing the webhook secret on staging triggers "WebhooksSilent" within the window.
- [ ] `[S]` Each signal query's `EXPLAIN` shows an index range scan on `CreatedAt`, under 50 ms on production-sized data.
- [ ] `[S]` A sample alert contains no tenant name, phone or order id.
- [ ] `[A]` Gauges stay flat in series count as tenants grow; a stale signal shows "stale", not zero.

## Pitfalls

- **Watching only HTTP errors** → declined payments and silent webhooks are all `200` → business ratios.
- **Absolute thresholds ("< 50 payments/hour")** → pages every night and every Friday → ratio against the flow's own baseline with a volume floor.
- **Counting from logs or analytics events** → sampling and ad blockers change the number → business tables.
- **Tenant as a label** → series explode and tenant names reach the alert channel → staff drill-down instead.

## Related

`backend/reporting/metric-anomaly-alerts.md` · `quality/observability/alerting.md` · `quality/observability/metrics.md` · `domains/payments-egypt/gateway-checkout.md` · `domains/fintech/reconciliation.md` · `quality/reliability/data-integrity-reconcilers.md`
