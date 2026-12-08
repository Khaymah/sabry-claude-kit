# Log retention and cost

- **Situation:** the log service bill doubled, Better Stack or Grafana Cloud warns about ingest limits, Loki filling the disk, "how long do we keep logs?", a bug loop that wrote 50 GB in a night, the incident needed logs from 3 weeks ago and they were gone, a user's deletion request and the logs that still hold their id, debug logging left on in production.
- **Skip when:** what to log and redaction: `quality/observability/logging.md`; journald and logrotate caps on one VPS: `devops/monitoring-logs.md`; setting up the shipper (Vector), labels and transport: `devops/log-shipping.md`; personal data found in logs: `security/log-scrubbing-pii.md`; retention of business tables, audit and security events: `backend/data/data-retention.md`, `backend/data/audit-log.md`, `security/security-events.md`.
- **Decision:** every log stream belongs to a class with a written retention and a daily volume budget (application lines 30 days, sampled Nginx access lines 14 days, errors 90 days in the error tracker, `debug` on in production only for an hour at a time), enforced by the store itself (Loki compactor or the vendor's plan) plus an ingest rate limit, so a bug can raise volume but never the bill or the disk beyond the cap; anything that must be kept longer (audit, security, money) is a database table, not a log. Retentions, budgets and sample rates are defaults when the project or the client contract has none; legal periods are confirmed by the owner's lawyer, and no personal data in logs plus enforced caps are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One VPS, logs on disk: size caps and a written retention line |
| Standard | Central log store (Loki, Better Stack, Grafana Cloud): classes, retention per class, ingest limit, volume alert |
| Advanced | Several services or a contract on log retention: per-stream retention, archive tier, monthly cost review |

## Rules

### Minimum — always, never cut

- Logs have a cap by size and age on every host (`devops/monitoring-logs.md`); nothing is "kept forever" by default.
- The retention of each log class is written in the project's retention table (`backend/data/data-retention.md`), so a deletion request can be answered: personal ids in logs age out with the class.
- Records that must survive (who changed what, money movements, sign-in failures) live in their tables, which have their own retention; logs are for debugging and may disappear.

### Standard — adds

- Labels on the central store are the bounded set from `devops/log-shipping.md` (`host`, `unit`, `env`); request id, tenant id, user id and level stay inside the JSON line. Every extra label value multiplies streams and cost.
- Volume control at the source: `debug` off in production; access lines for `2xx`/`3xx` sampled (default 10%, `logging.md`), `4xx` kept except `429`, which is counted, not logged per request; `5xx` and `warn`/`error` always kept.
- `Logging.Level = debug` set through `SystemSettings` carries an `Until` (default 1 hour) and reverts by itself.
- The store enforces retention (Loki `retention_period` with the compactor's retention enabled, or the vendor plan's retention) and an ingest rate limit per tenant of the store and per stream.
- Alert when daily ingest passes 2× its 7-day average or 80% of the plan's quota; the alert names the top stream by bytes.
- One shipper per host (Vector per `devops/log-shipping.md`, or the vendor agent where the project already uses it); Promtail is deprecated and is not chosen for new setups.
- Budget estimate written next to the retention table: requests per day × bytes per line × kept fraction × days.

### Advanced — adds

- Per-stream retention by `unit`: Nginx access 14 days, application 30 days (Loki `retention_stream`); errors are kept 90 days in the error tracker (`quality/observability/error-tracking.md`), not by a longer log retention.
- An archive tier only when a contract or regulation demands longer: compressed daily exports to object storage with a lifecycle rule that deletes at the agreed age and object lock where tampering matters.
- Monthly review of the top 10 log lines by volume; the noisiest stable message is fixed at the source.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Bug loop logs the same error 10,000 times/s for 6 hours | Loki's per-stream limit rejects the excess (`429` to the shipper), journald's rate limit drops locally; the error tracker groups it as one issue; ingest alert fires; bill and disk stay within the cap |
| `debug` turned on for an incident and forgotten | Reverts after its `Until`; the ingest alert shows the jump while it was on |
| Incident review needs logs from 20 days ago | Application logs are kept 30 days centrally; during an incident the owner exports the window at once (`practices/incident-postmortem.md`), because rotation does not wait |
| User asks to delete their data; logs hold their `UserId` | Logs hold ids, never names or phones; the reply states logs age out within 30 days per the published retention; no hand-editing of log files (policy text confirmed by the owner's lawyer) |
| Client asks for "all logs about our company" | Never raw shared logs (other tenants' lines); staff export filtered by the `TenantId` field after review, or the client uses the audit log screen |
| Attacker sends 3,000 junk requests/s to inflate the log bill | Junk gets `404`/`429`; once the edge rate limit trips, `429`s are counted, not logged; the remaining `404` lines are bounded by the ingest limit, so the bill holds |
| Request id added as a Loki label "to search faster" | Refused: each request becomes a stream; search by `| json | RequestId="…"` within a time range instead |
| Data at 100×: 2,000 requests/s at 400 bytes per access line | 69 GB/day unsampled; with 10% sampling of `2xx` about 7 GB/day; 14 days ≈ 100 GB, which is the figure in the budget and the plan |
| Twice / parallel: Vector and a vendor agent both ship the same journal | Every line billed twice; one shipper per host, checked by comparing daily line counts with `journalctl` |
| Archive bucket kept "just in case" for 3 years | No contract or legal reason → lifecycle deletes at the agreed age; keeping personal data longer than needed is itself a risk |

## Example — Standard, Loki limits and access-log sampling

```yaml
limits_config:
  retention_period: 720h
  retention_stream:
    - selector: '{unit="nginx.service"}'
      priority: 1
      period: 336h
  ingestion_rate_mb: 4
  ingestion_burst_size_mb: 8
  per_stream_rate_limit: 3MB
  per_stream_rate_limit_burst: 15MB
compactor:
  working_directory: /var/lib/loki/compactor
  retention_enabled: true
  delete_request_store: filesystem
```

```ts
export const AccessLog = createMiddleware<AppEnv>(async (c, Next) => {
  const Start = performance.now()
  await Next()
  const Status = c.res.status
  if (c.req.path === "/health" || c.req.path === "/ready" || Status === 429) return
  if (Status < 400 && Math.random() >= GetSetting("Logging.AccessSampleRate")) return
  c.get("Log").info({ Method: c.req.method, Route: routePath(c, -1), Status, DurationMs: Math.round(performance.now() - Start) }, "request")
})
```

Application lines fall under the 720 h default; Nginx lines, shipped under their unit label, keep 14 days. Use the unit names your shipper actually sets. `429`s are counted by the rate limiter's metric (`backend/reliability/rate-limit.md`). Retention options need the compactor running; check the option names against the installed Loki major. `Logging.AccessSampleRate` is a validated setting between 0 and 1 (`backend/data/system-settings-table.md`).

Other stacks: Better Stack and Grafana Cloud set retention per source or per plan and expose usage to alert on; Elastic uses ILM policies (hot, delete phases); CloudWatch log groups take a retention in days.

## Verify

- [ ] `[M]` The retention table lists every log class with days and reason.
- [ ] `[S]` Streams in the store carry only `host`, `unit`, `env` labels; `logcli series '{env=~".+"}'` count stays flat as traffic grows.
- [ ] `[S]` A loop writing 50,000 lines/s on staging is cut by the ingest limit and fires the volume alert.
- [ ] `[S]` Setting `debug` with a 5-minute `Until` reverts on its own.
- [ ] `[A]` A line older than its class retention is no longer returned by the store.

## Pitfalls

- **Retention by "the disk will tell us"** → disk full stops Postgres → caps by size and age on every host.
- **Logs as the audit trail** → the record vanishes at day 14 → audit and security tables.
- **Ids as labels** → stream explosion and a large bill → bounded labels, ids in the body.
- **Unsampled success lines at scale** → most of the bill is `200 GET` → sample successes, keep failures.

## Related

`quality/observability/logging.md` · `devops/log-shipping.md` · `devops/monitoring-logs.md` · `security/log-scrubbing-pii.md` · `backend/data/data-retention.md` · `security/security-events.md`
