# Postgres streaming replica and manual failover

- **Situation:** "we need a standby database", "if the server dies we lose hours", the client's RTO is under the restore time, set up a replica for reports, "promote the replica", replica lag, `pg_wal` growing because of a replication slot, the old primary came back after a failover.
- **Skip when:** managed Postgres with a high-availability option (the provider fails over; keep the fencing and reconciliation rules); the agreed RTO is met by a restore from `devops/postgres-pitr.md`; read routing from the app side only (`backend/reporting/read-replicas-warehouse.md`).
- **Decision:** one asynchronous physical streaming replica on a second VPS in another data centre, fed through a named replication slot over a private network with a capped `max_slot_wal_keep_size`; failover is a manual, written procedure (fence the old primary, promote, repoint the app, switch DNS), never automatic with only two nodes, and the replica never replaces backups.

## Levels

| Level | Pick when |
|---|---|
| Minimum | No replica: backups and PITR meet the RTO. Do not add one "to be safe" |
| Standard | RTO under the measured restore time, or reports hurting the primary: one async replica, slot with cap, lag alert, failover runbook drilled |
| Advanced | SLA with automatic failover: three-node Patroni (or the provider's HA), synchronous `ANY 1` commit for money, connection routing by role |

## Rules

### Minimum — always, never cut (once a replica exists)

- Replication runs over a private network (provider VLAN or WireGuard, `10.8.0.0/24` below). Postgres listens on `localhost` plus that private address only; ufw allows 5432 only from the peer's private IP.
- A dedicated role `replicator` with `REPLICATION` and `LOGIN` only, password in `/var/lib/postgresql/.pgpass` (mode `600`) on the replica; `pg_hba.conf` line `hostssl replication replicator 10.8.0.2/32 scram-sha-256`. Never `trust`, never `0.0.0.0/0`.
- The replica uses a named physical slot, and the primary sets `max_slot_wal_keep_size = 20GB` (under a third of free disk): a dead replica can never fill the primary's disk; past the cap the slot is lost and the replica is rebuilt.
- Same major version on both; minor updates go to the replica first, then the primary.
- The replica is not a backup: a `DELETE` or a bad migration reaches it within a second. WAL archiving and PITR stay on (`devops/postgres-pitr.md`).
- Failover is decided by a person. Before promoting, the old primary is fenced: powered off from the provider console, or its Postgres stopped and 5432 plus 80/443 closed. Two writable primaries is the one unrecoverable outcome.
- Asynchronous replication loses up to the replay lag of committed transactions on failover. After failover, payments and webhooks since the lag window are reconciled from the providers (`devops/disaster-recovery-drill.md`).

### Standard — adds

- The standby VPS is provisioned from the same script as the primary (app, Nginx, units), with the app units stopped and timers masked, so failover is promote + start, not a rebuild.
- Alerts: `pg_stat_replication` row missing for the replica, `replay_lag` over 60 s for 5 minutes, slot `wal_status` not `reserved`.
- `wal_log_hints = on` on both nodes from day one, so the old primary can rejoin with `pg_rewind` instead of a full copy.
- Reports read from the replica through a separate client (`backend/reporting/read-replicas-warehouse.md`). `hot_standby_feedback` stays off (it bloats the primary); when long reports get cancelled, raise `max_standby_streaming_delay` on the replica from its 30 s default to a bounded value such as `5min`, never `-1`.
- The failover runbook is drilled on staging every 6 months with the time recorded against the RTO.

### Advanced — adds

- Patroni with a three-member etcd (or Consul) cluster for automatic failover with leader lease fencing; HAProxy or the driver's `target_session_attrs=read-write` routes writes.
- `synchronous_standby_names = 'ANY 1 (replica1, replica2)'` with two replicas, so one replica down never blocks writes.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Replica VPS is down for a weekend | Slot holds WAL up to 20 GB, then `wal_status` becomes `lost`; the primary's disk never fills; the alert fires; on the primary `SELECT pg_drop_replication_slot('replica1')`, then rebuild with `pg_basebackup -C -S replica1` (it fails with `already exists` if the old slot is not dropped) |
| Data at 100×: a bulk import writes 50 GB of WAL in an hour | Replica lags, the lag alert fires; if the cap is passed the slot is lost and the replica rebuilt; imports run in batches off-peak so lag stays under a minute |
| Primary dies at 13:00 Cairo with 4 s replay lag | Up to 4 s of commits are lost; after promotion, orders and payments from 12:55 are reconciled against the gateway's API before reopening checkout |
| Twice / parallel: the old primary boots again after the replica was promoted | It was fenced (powered off or 5432 and 80/443 closed) before promotion; it is rejoined with `pg_rewind` as a standby or wiped, never started as a primary |
| `pg_ctlcluster 17 main promote` run twice | The second run fails because the server is no longer in recovery; nothing changes |
| Attacker scans the primary's public IP for 5432 | Closed: Postgres listens on `localhost` and `10.8.0.1` only, ufw allows 5432 only from `10.8.0.2` |
| Someone tries `replicator` from another private host | `pg_hba.conf` allows that role only from `10.8.0.2/32` with `hostssl`; the attempt is rejected and logged |
| Report on the replica cancelled with `canceling statement due to conflict with recovery` | The 30 s default delay ran out; set `max_standby_streaming_delay = '5min'` on the replica (replay may lag that long during the report) or run that report on the primary off-peak; never `-1`, which lets replay lag without limit |
| App still writes to the old address after failover | `DATABASE_URL` points at the primary's private IP; changing it and redeploying the live release (`devops/env-config-management.md`) is a runbook step, checked by a write test |
| Accidental `DROP TABLE` on the primary | Replicated in under a second; recovery is PITR into a side cluster (`devops/postgres-pitr.md`), never promoting the replica |

## Example — Standard, PostgreSQL 17 on two Ubuntu 24.04 hosts

```
listen_addresses = 'localhost,10.8.0.1'
wal_level = replica
max_wal_senders = 5
max_replication_slots = 5
max_slot_wal_keep_size = 20GB
wal_log_hints = on
ssl = on
```

```
hostssl replication replicator 10.8.0.2/32 scram-sha-256
```

```bash
set -euo pipefail
sudo -u postgres psql -v ON_ERROR_STOP=1 -c "CREATE ROLE replicator WITH REPLICATION LOGIN"
sudo -u postgres psql -c "\password replicator"
ufw allow from 10.8.0.2 to any port 5432 proto tcp
```

```bash
set -euo pipefail
systemctl stop postgresql@17-main
sudo -u postgres find /var/lib/postgresql/17/main -mindepth 1 -delete
sudo -u postgres pg_basebackup -h 10.8.0.1 -U replicator -D /var/lib/postgresql/17/main \
  -R -C -S replica1 -X stream -P
systemctl start postgresql@17-main
sudo -u postgres psql -Atc "select pg_is_in_recovery()"
```

```sql
SELECT application_name, state, replay_lag, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn)) AS Behind
FROM pg_stat_replication;

SELECT slot_name, active, wal_status, safe_wal_size FROM pg_replication_slots;
```

Failover runbook, in order: fence the old primary from the provider console; on the replica `pg_ctlcluster 17 main promote`; set `DATABASE_URL` to the new primary in `/etc/app/app.env`; unmask timers and start `app@3000` and `app-worker`; run a write smoke test; switch DNS (TTL 300); reconcile providers. The second script runs on the replica host; `-R` writes `standby.signal`, `primary_conninfo` (with `passfile`) and `primary_slot_name`; `-C` fails if the slot already exists, so drop a lost slot on the primary first. Other stacks: managed HA (RDS Multi-AZ, Neon, Supabase) replaces this file except the reconciliation step.

## Verify

- [ ] `[S]` `select pg_is_in_recovery()` is `t` on the replica; `pg_stat_replication` on the primary shows `streaming`.
- [ ] `[S]` `nmap -p 5432 <primary public IP>` from outside shows `filtered` or `closed`, never `open`.
- [ ] `[S]` Stop the replica for 10 minutes: the lag alert fires; start it: lag returns under 5 s.
- [ ] `[S]` Staging failover drill: promote, app writes, old primary rejoined with `pg_rewind`, total time recorded under the RTO.
- [ ] `[A]` Killing the Patroni leader promotes another member within 30 s and the old one rejoins as a replica.

## Pitfalls

- **Slot without `max_slot_wal_keep_size`** → a dead replica fills the primary's disk and stops all writes → cap it.
- **Automatic failover with two nodes** (a script that promotes on a missed ping) → network blip, two primaries → manual or three-node consensus.
- **Treating the replica as the backup** → a bad `DELETE` is gone on both → PITR stays.
- **Opening 5432 to the internet for replication** → brute force and data exposure → private network, `hostssl`, IP-pinned `pg_hba`.

## Related

`devops/postgres-ops.md` · `devops/postgres-pitr.md` · `devops/disaster-recovery-drill.md` · `backend/reporting/read-replicas-warehouse.md` · `backend/data/read-your-writes.md` · `devops/monitoring-logs.md`
