# SLOs and error budgets

- **Situation:** a client asks "what uptime do you guarantee?", an SLA clause in a contract, "99.9%" written in a proposal with no way to measure it, "is it safe to ship this risky change this week?", pages that fire on every single error, choosing between feature work and stability work.
- **Skip when:** no paying users and no promised figure: the symptom alerts in `quality/observability/alerting.md` are enough. Alert routing, channels and runbook text stay there; this file defines what is measured, the target and what the budget decides.
- **Decision:** each critical user journey gets one SLI measured where users feel it (good ÷ valid requests at the edge, or an external probe when traffic is low), one SLO over a rolling 30 days set tighter than any SLA given to the client, and a written budget policy: while the budget is spent, only fixes and reliability work ship. Pages fire on multi-window burn rate, never on a single error. Journeys, targets and windows are defaults when the project has none; the contract's own SLA definition (what counts as downtime, maintenance exclusions) wins. Never promise a figure that nothing measures.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Not required: an uptime monitor and the alerts in `alerting.md` |
| Standard | A client asks for an uptime figure: one availability SLO from the external monitor, reported monthly |
| Advanced | An SLA in a contract, several journeys, Prometheus metrics: request-based SLIs, burn-rate pages, a signed budget policy |

## Rules

### Minimum — always, never cut

- No uptime percentage goes into a proposal, contract or status page unless a monitor outside the server measures it.

### Standard — adds

- Availability SLI from the external probe of a real API path through Nginx (`quality/observability/synthetic-uptime-checks.md`), every minute, from at least two locations; a minute is "down" when both locations fail.
- Default targets: 99.5% per 30 days (about 3 h 36 min of budget) for one VPS; 99.9% (about 43 min) only with a second server and a tested failover (`devops/disaster-recovery-drill.md`). One VPS cannot honestly promise 99.9%: one kernel update and one provider incident spend it.
- The SLA offered to the client is looser than the internal SLO (SLO 99.5% → SLA 99%), names how planned maintenance is announced and capped per month, and what the client gets when it is missed. The wording is confirmed by the owner's lawyer.
- The runbook records each SLO: journey, SLI, target, window, data source, who receives the monthly report.
- The monthly report lists the figure and each incident that spent budget, with minutes and cause (`practices/incident-postmortem.md`).

### Advanced — adds

- Request SLI per journey from `http_requests_total` and `http_request_duration_seconds` (`quality/observability/metrics.md`): valid = the journey's route patterns, excluding `4xx`; bad = `5xx` (including `503 OVERLOADED`) or slower than the latency threshold.
- The latency threshold is a histogram bucket boundary (`le="1"`), so the ratio is counted, not interpolated.
- Recording rules compute each ratio over 5 m, 30 m, 1 h and 6 h; alert rules read those series, not raw histograms.
- Burn rate for SLO 99.5% (budget 0.005): page when both 1 h and 5 m exceed 14.4 × budget (2% of the month in an hour); ticket when both 6 h and 30 m exceed 6 × budget (5% in six hours). The short window lets the alert clear minutes after the fix.
- Pages also require a minimum count of bad events in the long window (default 10), so a quiet journey does not page on two errors.
- Budget policy, signed by the owner: budget below zero → feature releases pause, risky migrations wait, the next cycle starts with the top reliability item; any incident that spent more than 20% of the budget gets a postmortem.
- Per-tenant SLOs only when a contract is per tenant, computed on demand from logs or business tables, never a `tenant` label on metrics.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A journey gets 30 requests per hour and 3 fail (10%, above the 7.2% fast-burn line) | The minimum-count guard (10 bad events in 1 h) stops the page; low-traffic journeys use the external probe as their SLI |
| Planned maintenance announced 48 h ahead per the contract | The deploy script pauses the probe and records the window; excluded from the SLA figure only as the contract allows; unannounced downtime always counts |
| Rate limiter answers `429` to a scraper | `4xx` is outside valid requests, so the budget is untouched; `503 OVERLOADED` to ordinary users is bad and counts |
| A broken mobile release sends thousands of `400`s | Not server budget; shown as a separate client-error ratio panel and handled as a release bug |
| Attacker floods random paths at 5,000 requests/s | Those land in `route="unmatched"`, which no journey includes; the edge limit answers `429`; only real `5xx` on journey routes count |
| Public status page asked to show per-client uptime | Aggregate per journey only; tenant names and ids never appear on it |
| Budget spent on day 12 of the window | Policy applies: fixes and reliability changes only until the rolling ratio recovers, unless the owner signs an exception |
| The probe service itself has an outage | Minutes with no data are marked "no data", counted neither up nor down; the second source (server metrics) fills the gap |
| Data at 100×: 3,000 requests/s across 60 route patterns | Recording rules over bounded labels (`route`, `status_class`) keep the SLI to a few series; alert evaluation reads `slo:*` series, cost flat |
| Twice / parallel: two app instances, one returns `5xx` | Ratios sum across instances (`sum` drops `instance`), so the burn is user-weighted; `/ready` takes the bad instance out (`quality/observability/health-checks.md`) |
| Each deploy causes 90 s of `502` | Counted every time; too short to page, but the monthly report shows the sum, which makes zero-downtime deploys the top reliability item |

## Example — Advanced, Prometheus rules (SLO 99.5% on checkout)

```yaml
groups:
  - name: slo-checkout
    rules:
      - record: slo:checkout_errors:ratio_rate5m
        expr: sum(rate(http_requests_total{route=~"/api/v1/checkout.*",status_class="5xx"}[5m])) / sum(rate(http_requests_total{route=~"/api/v1/checkout.*",status_class=~"2xx|3xx|5xx"}[5m]))
      - record: slo:checkout_errors:ratio_rate1h
        expr: sum(rate(http_requests_total{route=~"/api/v1/checkout.*",status_class="5xx"}[1h])) / sum(rate(http_requests_total{route=~"/api/v1/checkout.*",status_class=~"2xx|3xx|5xx"}[1h]))
      - record: slo:checkout_errors:ratio_rate30m
        expr: sum(rate(http_requests_total{route=~"/api/v1/checkout.*",status_class="5xx"}[30m])) / sum(rate(http_requests_total{route=~"/api/v1/checkout.*",status_class=~"2xx|3xx|5xx"}[30m]))
      - record: slo:checkout_errors:ratio_rate6h
        expr: sum(rate(http_requests_total{route=~"/api/v1/checkout.*",status_class="5xx"}[6h])) / sum(rate(http_requests_total{route=~"/api/v1/checkout.*",status_class=~"2xx|3xx|5xx"}[6h]))
      - alert: CheckoutBudgetFastBurn
        expr: |
          slo:checkout_errors:ratio_rate1h > 14.4 * 0.005
          and slo:checkout_errors:ratio_rate5m > 14.4 * 0.005
          and sum(increase(http_requests_total{route=~"/api/v1/checkout.*",status_class="5xx"}[1h])) > 10
        labels: { severity: page }
        annotations: { summary: "Checkout is spending its monthly error budget fast", runbook: "Runbook §Checkout" }
      - alert: CheckoutBudgetSlowBurn
        expr: slo:checkout_errors:ratio_rate6h > 6 * 0.005 and slo:checkout_errors:ratio_rate30m > 6 * 0.005
        labels: { severity: ticket }
        annotations: { summary: "Checkout error budget burning steadily", runbook: "Runbook §Checkout" }
```

Latency SLI for the same journey: `1 - sum(rate(http_request_duration_seconds_bucket{route=~"/api/v1/checkout.*",le="1"}[1h])) / sum(rate(http_request_duration_seconds_count{route=~"/api/v1/checkout.*"}[1h]))`; it counts every method and status, so restrict it to the journey's `POST` routes when reads dominate. Budget left for the monthly report: `1 - (error ratio over [30d]) / 0.005`, where the 30-day ratio is the same bad ÷ valid expression with `[30d]`; below zero means the budget is spent.

Other stacks: without Prometheus, Better Stack or UptimeRobot SLA reports give the Standard figure; Grafana Cloud and Sloth generate the same recording and alert rules from a short SLO spec.

## Verify

- [ ] `[M]` Every uptime figure in the proposal or contract names its monitor.
- [ ] `[S]` The runbook lists journey, SLI, target, window and source; last month's report matches the monitor's export.
- [ ] `[S]` The SLA text is looser than the SLO and states the maintenance rule.
- [ ] `[A]` `promtool check rules slo.yml` passes.
- [ ] `[A]` A forced `5xx` burst on staging pages within 5 minutes and resolves within 10 minutes of stopping it.
- [ ] `[A]` `curl` to 1,000 random paths leaves every `slo:*` series unchanged.

## Pitfalls

- **100% target** → every deploy is a breach and the number stops meaning anything → a target below what users notice, with a budget.
- **SLI measured inside the app only** → the server is down, no data arrives, the dashboard says "fine" → external probe or edge metrics.
- **Counting `4xx` as errors** → client bugs and scanners spend the budget → exclude them and track them apart.
- **Averages for latency** → a slow tail hidden by fast health calls → a bucket threshold on the journey's routes.

## Related

`quality/observability/alerting.md` · `quality/observability/metrics.md` · `quality/observability/synthetic-uptime-checks.md` · `quality/observability/ops-dashboards.md` · `devops/monitoring-logs.md` · `practices/incident-postmortem.md`
