# PostgreSQL monitoring

- **Situation:** "the site froze and the database had 100 connections", a migration that locked a table and queued every request behind it, `pg_wal` filling the disk, a replica hours behind, WAL archiving failing for a week, transaction id wraparound warnings, "what should I watch on Postgres?", postgres_exporter alerts.
- **Skip when:** tuning settings, monthly vacuum checks and upgrades: `devops/postgres-ops.md`. Finding which query is slow: `quality/performance/slow-query-triage.md`. A managed database whose console already alerts on these signals (still check the list below is covered).
- **Decision:** a small set of Postgres signals is checked every minute or five from a dedicated `pg_monitor` login, each with a threshold and an action: connections against `max_connections`, the oldest open transaction, sessions blocked by locks, transaction id age, WAL retained by replication slots, replica lag and WAL archive failures, plus deadlocks as a ticket; everything else (cache hit, temp files, table sizes) is a dashboard. Thresholds and the tool are defaults when the project has its own; the monitor role holding no table privileges, query text never leaving the server in alerts, and the exporter never being public are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any production database: connections, oldest transaction, disk (from `devops/monitoring-logs.md`) |
| Standard | Paying client: all signals below from a timer script or exporter, with backups by WAL archiving checked |
| Advanced | Replica, several app instances, Prometheus: postgres_exporter, lag and slot alerts, dashboards per signal |

## Rules

### Minimum — always, never cut

- Monitoring logs in as its own role: `CREATE ROLE monitor LOGIN PASSWORD … IN ROLE pg_monitor` with `statement_timeout = '5s'`; never the app role, never a superuser (`security/least-privilege-db-roles.md`).
- Connections: warn above 80% of `max_connections` for 5 minutes, page above 95%.
- Oldest open transaction of a client backend: warn above 5 minutes. A long transaction blocks vacuum on every table and is the usual cause of bloat and lock queues (`quality/performance/long-transactions.md`).
- Alert text carries pid, duration, `application_name`, `wait_event` and the table name; never `pg_stat_activity.query`, which can hold literals a developer inlined.

### Standard — adds

- Blocked sessions (`cardinality(pg_blocking_pids(pid)) > 0`) for more than 2 minutes: warn with the blocking pid and its `application_name`; a migration should have hit its `lock_timeout` first (`backend/data/migrations.md`).
- Transaction id age (`max(age(datfrozenxid))`): warn above 500 million, page above 1 billion; Postgres stops accepting writes near 2 billion.
- WAL archiving (`pg_stat_archiver`): page when `failed_count` rises or `last_archived_time` is older than 15 minutes while writes happen; failing archiving means the stated RPO is already broken (`devops/backups-restore.md`).
- Deadlocks (`pg_stat_database.deadlocks`, a counter): any increase opens a ticket with the time; fix the lock order (`quality/performance/deadlocks-lock-waits.md`).
- The check runs from a systemd timer through the `Check` helper in `devops/monitoring-logs.md` (notify on start, repeat after 4 hours, "resolved" once), or postgres_exporter at Advanced.
- On PostgreSQL 16+, `reserved_connections = 3` and `GRANT pg_use_reserved_connections TO monitor`, so the monitor still connects when the app has taken every slot; on older versions a refused monitor connection is itself the page.

### Advanced — adds

- postgres_exporter listening on `127.0.0.1` (or the private network), scraped by Prometheus; per-table collectors limited to the 20 largest tables by custom query, never every table.
- Replication (`devops/postgres-replication-failover.md`): the replica's `pg_stat_replication` row missing, `replay_lag` above 60 s for 5 minutes, or a slot whose `wal_status` is not `reserved` warns; an inactive slot or one retaining more than half of `max_slot_wal_keep_size` warns; abandoned slots are dropped by hand after checking the consumer is gone.
- Dashboards only (no alert): cache hit ratio, temp bytes per minute, rows fetched vs returned, checkpoint timing, database and top table sizes, `pg_stat_statements` top 10 by total time.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A migration takes `ACCESS EXCLUSIVE` on `Orders` and waits behind a long report | Sessions waiting on the lock for over 2 minutes alert on the next run, naming the blocking pid; `lock_timeout` should have failed the migration, so the runbook kills the migration, not the app |
| Developer left a `psql` session in `BEGIN` over lunch | Oldest-transaction warn at 5 minutes names the pid and `application_name = psql`; `idle_in_transaction_session_timeout` (`devops/postgres-ops.md`) ends it at 60 s if set |
| The app exhausted every connection | On PG16+ the monitor uses a reserved slot and reports 100%; on older versions its failed login raises the page |
| Replica decommissioned but its slot left behind | `active = false` and retained WAL growing: warns long before `pg_wal` fills the disk |
| WAL archive bucket credentials expired | `failed_count` rises: page; RPO is broken until fixed, and a fresh base backup follows the fix |
| Attacker reaches a public `:9187` exporter | Never happens by design: bound to `127.0.0.1` and closed in `ufw`; the exporter exposes no query text by default and the monitor role cannot read tables |
| Tenant asks why their report was slow | Per-tenant analysis comes from logs and `pg_stat_statements` by query shape; tenant ids are never metric labels |
| Data at 100×: schema-per-tenant with 30,000 tables | Per-table metrics would create hundreds of thousands of series; only the top 20 by `relpages` are exported; size checks read `pg_class`, not `pg_total_relation_size` on every table each minute |
| Data at 100×: 2,000 connections through PgBouncer | The signals are read on Postgres itself (server connections), plus PgBouncer's `SHOW POOLS` waiting clients (`quality/performance/connection-pooling.md`) |
| Twice / parallel: the timer fires while the previous check still runs | systemd does not start a service that is already active; the role's `statement_timeout = 5s` bounds each run |
| Twice / parallel: primary and replica both run the script | Slot, archiver and `pg_current_wal_lsn()` checks run on the primary only (`pg_is_in_recovery()` false); the replica reports its own replay delay |

## Example — Standard, SQL + bash timer

```sql
WITH Act AS (SELECT * FROM pg_stat_activity WHERE backend_type = 'client backend'),
Oldest AS (SELECT pid, application_name, extract(epoch FROM now() - xact_start)::int AS s FROM Act WHERE xact_start IS NOT NULL ORDER BY xact_start LIMIT 1),
Blocked AS (SELECT pid, pg_blocking_pids(pid) AS by FROM Act WHERE wait_event_type = 'Lock' AND now() - query_start > interval '2 minutes')
SELECT
  (SELECT count(*) FROM Act) AS "Connections",
  current_setting('max_connections')::int AS "MaxConnections",
  coalesce((SELECT s FROM Oldest), 0) AS "OldestXactSeconds",
  (SELECT count(*) FROM Blocked WHERE cardinality(by) > 0) AS "Blocked",
  (SELECT max(age(datfrozenxid)) FROM pg_database) AS "XidAge",
  CASE WHEN pg_is_in_recovery() THEN 0 ELSE (SELECT coalesce(max(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)), 0)::bigint FROM pg_replication_slots) END AS "SlotRetainedBytes",
  (SELECT count(*) FROM pg_replication_slots WHERE NOT active) AS "InactiveSlots",
  (SELECT failed_count FROM pg_stat_archiver) AS "ArchiveFailures",
  (SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()) AS "Deadlocks",
  coalesce((SELECT pid || ' ' || coalesce(nullif(application_name, ''), '-') FROM Oldest), '-') AS "OldestXactWho",
  coalesce((SELECT string_agg(DISTINCT b::text, ',') FROM Blocked, unnest(by) b), '-') AS "BlockingPids";
```

```bash
set -euo pipefail
source /opt/app/monitor/check.sh
State=/var/lib/app-monitor
RepeatSeconds=14400
IFS='|' read -r Conn Max Oldest Blocked XidAge SlotBytes Inactive ArchFail Deadlocks OldestWho Blockers < <(psql -qXAt -F'|' -h 127.0.0.1 -U monitor -d app -v ON_ERROR_STOP=1 -f /opt/app/monitor/pg.sql)
PrevArch=$(cat "$State/pg_arch" 2>/dev/null || echo "$ArchFail"); echo "$ArchFail" > "$State/pg_arch"
PrevDead=$(cat "$State/pg_dead" 2>/dev/null || echo "$Deadlocks"); echo "$Deadlocks" > "$State/pg_dead"
Check pg_connections "$([ $((Conn * 100 / Max)) -ge 80 ] && echo 1 || echo 0)" "$(hostname): postgres connections $Conn/$Max"
Check pg_connections_page "$([ $((Conn * 100 / Max)) -ge 95 ] && echo 1 || echo 0)" "$(hostname): PAGE postgres connections $Conn/$Max"
Check pg_long_xact "$([ "$Oldest" -ge 300 ] && echo 1 || echo 0)" "$(hostname): transaction open ${Oldest}s, pid and app $OldestWho"
Check pg_blocked "$([ "$Blocked" -gt 0 ] && echo 1 || echo 0)" "$(hostname): $Blocked sessions blocked over 2 min by pids $Blockers"
Check pg_xid "$([ "$XidAge" -ge 500000000 ] && echo 1 || echo 0)" "$(hostname): xid age $XidAge"
Check pg_slots "$([ "$Inactive" -gt 0 ] || [ "$SlotBytes" -ge 10737418240 ] && echo 1 || echo 0)" "$(hostname): replication slot retaining $((SlotBytes / 1048576)) MB"
Check pg_archive "$([ "$ArchFail" -gt "$PrevArch" ] && echo 1 || echo 0)" "$(hostname): WAL archiving failing"
Check pg_deadlock "$([ "$Deadlocks" -gt "$PrevDead" ] && echo 1 || echo 0)" "$(hostname): $((Deadlocks - PrevDead)) deadlocks since last check"
```

`check.sh` holds `Notify` and `Check` from `devops/monitoring-logs.md`; the monitor's password lives in `/root/.pgpass` (mode 600), never on the command line. The script runs on the primary from a systemd timer every 5 minutes (every minute for connections at Advanced, through the exporter). Blocked-session detail for the runbook: `SELECT pid, pg_blocking_pids(pid), wait_event_type, now() - query_start FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0`.

Other stacks: postgres_exporter's default collectors cover connections, locks, replication, archiver and database stats; Netdata's Postgres collector covers most of them on a single VPS. Managed Postgres: map each signal to the provider's metric and alert.

## Verify

- [ ] `[M]` `\du monitor` shows membership of `pg_monitor` only; `SELECT 1 FROM "Orders" LIMIT 1` as `monitor` fails with permission denied.
- [ ] `[M]` A `BEGIN` left open in `psql` for 6 minutes raises the long-transaction alert, with no query text in it.
- [ ] `[S]` `LOCK TABLE "Orders"` in one session and a write in another: the blocked alert fires within the next run.
- [ ] `[S]` An archive command forced to fail on staging raises the archive page.
- [ ] `[A]` `ss -ltn | grep 9187` shows `127.0.0.1` only; series count from the exporter stays flat as tenants are added.

## Pitfalls

- **Monitoring through the app's pool or role** → when the pool is full, the monitor is blind exactly when needed → its own role and a reserved slot.
- **Alert on cache hit ratio below 99%** → noise on every report run → dashboard it, alert on symptoms.
- **Query text in the alert** → national ids and phones pasted into a chat group → pid, duration and table only.
- **No check on WAL archiving** → backups silently stop, discovered during a restore → archiver failures page.

## Related

`devops/postgres-ops.md` · `devops/monitoring-logs.md` · `devops/backups-restore.md` · `quality/performance/slow-query-triage.md` · `quality/performance/vacuum-bloat.md` · `security/least-privilege-db-roles.md`
