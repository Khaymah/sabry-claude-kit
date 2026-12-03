# Operations dashboards

- **Situation:** "build a Grafana dashboard", 40 panels nobody can read during an incident, "did the deploy cause this?", a dashboard that hammers the production database every 5 seconds, the client asking for "a monitoring screen", dashboards edited in the UI and lost, Grafana open on the internet.
- **Skip when:** business KPI tiles for the owner or tenants (sales today, top products): `backend/reporting/dashboards-kpis.md` and `backend/reporting/embedded-analytics.md`. Which metrics to emit: `quality/observability/metrics.md`. A Minimum project with an uptime monitor and an error tracker only.
- **Decision:** one overview dashboard per system answers "is it broken, since when, and where" in 30 seconds, in a fixed top-to-bottom order (user symptoms → changes → dependencies and queues → saturation), with deploy annotations on every graph; it is stored as JSON in the repo and provisioned read-only, sits behind a login, reads Prometheus or a read-only replica with a refresh no faster than one minute, and shows no tenant or customer data. Panel choice, tool and layout are defaults when the project has its own; no public dashboards, no tenant-selectable variables over tenant data, and read-only, time-limited queries are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Host graphs from Netdata or the provider's console; no custom dashboard |
| Standard | Production with Grafana: one overview dashboard from the repo, deploy annotations, login required |
| Advanced | Several services: one overview per service plus a drill-down per area (database, queues, providers), linked from alerts |

## Rules

### Minimum — always, never cut

- Any dashboard tool is reachable only after login (SSO or password plus 2FA), or only through the VPN/SSH tunnel; never on a public port with default credentials.
- No panel shows customer names, phones, emails, tokens or query text; panels show counts, ratios and durations.

### Standard — adds

- Row 1, user symptoms: availability or SLO burn (`quality/observability/slo-error-budgets.md`), request rate, `5xx` ratio, p95 per journey, the business signals (`quality/observability/business-metrics-monitoring.md`).
- Row 2, changes: deploys and kill-switch changes as annotations across every graph, so "what changed at 14:05" is visible without asking.
- Row 3, dependencies: outbound calls per provider (rate, error ratio, p95), breaker state, queue age per queue (`quality/observability/queue-monitoring.md`), outbox age.
- Row 4, saturation: DB connections and pool waiters, blocked sessions (`quality/observability/postgres-monitoring.md`), event-loop lag, CPU, memory, disk.
- Every graph has units, a threshold line matching its alert, and a description linking the runbook section.
- Dashboards are JSON files in the repo, provisioned from disk with UI edits disabled; a change is a pull request like code.
- SQL panels use a read-only role with `statement_timeout` (default 10 s), on the replica when one exists, over indexed recent ranges; the instance enforces a minimum refresh of 1 minute.
- Time zone `Africa/Cairo` for a team in Egypt (the browser zone otherwise), so graph times match the incident log's Cairo column; never a fixed `+02:00`.

### Advanced — adds

- One overview per service, one drill-down per area; every alert links its panel with the time range.
- Variables (route, provider, queue) are filled from metric label values, which are already closed sets.
- A CI step validates the dashboard JSON and fails if a panel queries a metric name that no longer exists.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Incident: ten people open the dashboard with 5 s refresh | The minimum refresh of 1 minute applies; Prometheus panels cost little; SQL panels go to the replica with a 10 s timeout, so the dashboard cannot take the database down with it |
| Someone fixes a panel in the UI during an incident | Saving is disabled for provisioned dashboards; they export the JSON into a pull request after the incident |
| Client asks for a Grafana dashboard filtered to their company | Refused: a `tenant` variable can be changed by the viewer to see other tenants; client-facing numbers come from the product's own permission-checked reports (`backend/reporting/embedded-analytics.md`) |
| Someone shares a "public dashboard" link or an external snapshot with the client | Public sharing and external snapshots are turned off in the Grafana settings; the client gets the status page instead |
| A metric was renamed and four panels show "No data" | The CI check fails the rename's pull request until panels are updated; panels that still render nothing show a red "No data" text, never a blank zero |
| A deploy at 14:05 and errors from 14:06 | The deploy annotation sits on every graph; the runbook's first step is "check the last annotation" (`practices/release-rollback.md`) |
| Attacker finds `grafana.example.com` via certificate logs | Login with 2FA, or the host is not public at all; the anonymous role is disabled; viewer accounts cannot edit data sources |
| Data at 100×: 30-day view of 60 routes at 3,000 requests/s | Panels read recording rules and `$__rate_interval`; max data points bounded; no raw histogram over 30 days per refresh |
| Twice / parallel: two pull requests change the same dashboard JSON | Git conflict resolved in review; what is merged is what is provisioned, never last-saved-in-UI wins |

## Example — Standard, Grafana provisioning and deploy annotations

```yaml
apiVersion: 1
providers:
  - name: app
    folder: App
    type: file
    disableDeletion: true
    allowUiUpdates: false
    options:
      path: /var/lib/grafana/dashboards/app
```

```bash
set -euo pipefail
printf 'header = "Authorization: Bearer %s"\n' "$(cat /etc/app/grafana.token)" | curl -fsS -m 10 -K - \
  -H "Content-Type: application/json" \
  -d "{\"tags\":[\"deploy\"],\"text\":\"api ${Version}\"}" \
  https://grafana.internal.example/api/annotations >/dev/null || echo "annotation failed, deploy continues"
```

| Row | Panel | Query |
|---|---|---|
| Symptoms | `5xx` ratio | `sum(rate(http_requests_total{status_class="5xx"}[$__rate_interval])) / sum(rate(http_requests_total[$__rate_interval]))` |
| Symptoms | p95 by route | `histogram_quantile(0.95, sum by (le, route) (rate(http_request_duration_seconds_bucket[$__rate_interval])))` |
| Dependencies | Oldest job age | `max by (name) (queue_oldest_age_seconds)` |
| Saturation | DB connections used | `sum(pg_stat_activity_count) / max(pg_settings_max_connections)` |

The provider file lives in `/etc/grafana/provisioning/dashboards/`, the JSON in the repo is copied to the `path` by the deploy script. The annotation call uses a Grafana service-account token with the annotation-writer permission only, passed through `-K -` so it never appears in `ps`; each dashboard has an annotation query on tag `deploy`. A failed annotation never fails the deploy. `pg_stat_activity_count` and `pg_settings_max_connections` are postgres_exporter's default names; check them against the installed exporter version.

Other stacks: Netdata dashboards cover Minimum hosts; Better Stack and Datadog dashboards follow the same four rows; the deploy annotation is their events or deployments API.

## Verify

- [ ] `[M]` Opening the dashboard URL in a private window asks for login; no default `admin/admin`.
- [ ] `[S]` The overview's first row shows symptoms; a test deploy's annotation appears on every graph.
- [ ] `[S]` Editing a provisioned dashboard in the UI cannot be saved; the JSON in the repo equals the provisioned one.
- [ ] `[S]` The SQL datasource user cannot `INSERT`; a 30 s query is cancelled at 10 s.
- [ ] `[A]` Renaming a metric in a test branch fails the dashboard CI check.

## Pitfalls

- **Every metric on one screen** → nobody finds the symptom → four rows, symptoms first.
- **SQL panels on the primary every 5 s** → the dashboard becomes the load → Prometheus, replica, 1-minute floor.
- **Dashboards built by clicking** → lost on the next rebuild, no review → JSON in the repo.
- **Tenant variable over tenant data** → one URL edit shows another company's figures → product reports for clients.

## Related

`quality/observability/metrics.md` · `quality/observability/slo-error-budgets.md` · `quality/observability/queue-monitoring.md` · `quality/observability/postgres-monitoring.md` · `quality/observability/business-metrics-monitoring.md` · `backend/reporting/dashboards-kpis.md`
