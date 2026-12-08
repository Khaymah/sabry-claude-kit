# PostgreSQL major upgrade

- **Situation:** "upgrade Postgres 14 to 17", the running major reaches end of life, an Ubuntu release upgrade brings a new Postgres, an extension needs a newer major, "how long will the site be down".
- **Skip when:** minor updates (17.2 → 17.4: a package update and a restart, `devops/postgres-ops.md`); managed Postgres, where the provider's upgrade button replaces the commands below but the rehearsal, backup and analyze steps still apply.
- **Decision:** rehearse on a restored copy first, then in an announced window: stop writers, take a fresh verified backup and a provider snapshot, run `pg_upgradecluster -m upgrade` (pg_upgrade in copy mode; `-m dump` is fine under 10 GB; `--link` only when disk is short, and only after a snapshot), analyze in stages, smoke-test before reopening, and keep the old cluster stopped but intact for 7 days. The go/no-go decision is made before traffic returns; after that, the way back is a restore that loses new writes.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any production database: rehearsal, fresh backup, writers stopped, analyze, smoke test |
| Standard | Paying client: timed rehearsal, announced window, backup tool re-initialised, CI and replica versions aligned the same day |
| Advanced | Downtime budget under 15 minutes or data over 200 GB: logical replication to the new major, then a short switchover |

## Rules

### Minimum — always, never cut

- Rehearse on a scratch server restored from last night's backup, using the exact commands of the runbook, and record the duration. The real window is the rehearsal time × 1.5 plus 30 minutes.
- The rehearsal copy holds real customer data: same access rules as production, never a laptop, destroyed after (`security/personal-data.md`).
- Install the new major from the PGDG apt repository, plus every extension package for it (`postgresql-17-pgvector`, `postgresql-17-postgis-3`). `pg_upgrade --check` fails on a missing one; the rehearsal finds it, not the window.
- Stop every writer before the upgrade: both app slots, the worker, and server timers that touch the database (backup, cleanup), so nothing writes to the old cluster after the backup.
- Fresh backup right before the upgrade, verified with `pg_restore --list`, plus a provider snapshot (`devops/backups-restore.md`).
- After the upgrade, run `vacuumdb --all --analyze-in-stages`. Before PostgreSQL 18, `pg_upgrade` does not carry planner statistics, and the first queries without them can be 100× slower.
- Never delete the old cluster until the new one has run 7 days in production.

### Standard — adds

- Announce the window to the client 3 working days ahead, in Africa/Cairo time computed for that date (DST applies), outside Thursday evening and Friday for shops and outside month-end for payroll and accounting.
- Copy mode (default) when free disk is above the data size × 1.2; the old cluster stays startable for rollback until you reopen traffic. Link mode (`--link`) needs minutes instead of hours but, once the new cluster starts, the old one cannot be started again: snapshot first.
- Compare `postgresql.conf` of both clusters after the upgrade; the tuned memory, logging and `shared_preload_libraries` lines must be present in the new one.
- Backups: re-initialise the backup tool for the new major (`pgbackrest stanza-upgrade` or a new wal-g prefix) and take a full base backup immediately; WAL from the old major cannot restore into the new one.
- The same day, bump the Postgres image tag in CI (`devops/ci-cd.md`) and any replica or staging server.
- If the OS was upgraded too (glibc changed), reindex text indexes or run `ALTER DATABASE … REFRESH COLLATION VERSION` only after `REINDEX`; mismatched collations corrupt unique and btree indexes on text silently.

### Advanced — adds

- Logical replication from old to new major (publication on old, subscription on new), catch-up, then a switchover of a few minutes: stop writers, wait for lag 0, sync sequences (`setval` per sequence), point the app at the new cluster.
- Sequences, schema changes and large objects are not replicated logically: freeze migrations during the replication period and copy sequences at switchover.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `pg_upgrade --check` reports an extension missing for the new major | Install its package for the new major and re-check; if no build exists, stay on the old major and record the blocker |
| Smoke test fails after the upgrade in copy mode, traffic still closed | Stop the new cluster, start the old one on 5432, start the app: back in minutes, no data lost |
| Bug found the next morning, after users wrote for 8 hours | Old cluster is stale; fix forward on the new major, or restore the pre-upgrade backup and lose 8 hours, decided by the owner, never silently |
| A deploy pipeline runs migrations during the window | Production environment in CI is locked (deploys paused) for the window; the deploy script's lock file is held by the upgrade runbook |
| Attacker scans during the window and finds the old cluster on 5433 | It listens on `localhost` like the new one (`pg_hba` copied); no port is opened for the upgrade |
| Tenant data in the rehearsal copy shown to a contractor | Not allowed: the rehearsal box has production access rules; a contractor gets the anonymised staging copy (`devops/staging-environment.md`) |
| Data at 100×: 300 GB database, 30-minute budget | Copy mode would take hours: link mode with a snapshot, or Advanced logical replication; `--jobs` equal to cores; analyze in stages makes the site usable within minutes |
| Twice / parallel: the backup timer starts mid-upgrade | The backup timer and any running backup service are stopped right after the deploy lock and restarted only after the new base backup succeeds |
| Glibc changed with the OS upgrade, unique index on `Email` | Duplicate emails can slip in; `REINDEX` on text indexes runs before reopening, and a duplicate-check query runs on unique text columns |
| Queries slow for an hour after reopening | Statistics missing: `--analyze-in-stages` finished? `pg_stat_user_tables.last_analyze` checked before reopening |

## Example — Standard, Ubuntu with PGDG packages

```bash
set -euo pipefail
Old=14
New=17
apt-get install -y "postgresql-$New" "postgresql-$New-pgvector"
exec 9>/var/lock/app-deploy.lock
flock -n 9 || { echo "deploy running"; exit 1; }
systemctl stop 'app@*' app-worker app-backup.timer app-backup.service app-prune.timer
Need=$(( $(du -sk "/var/lib/postgresql/$Old/main" | cut -f1) * 12 / 10 ))
[ "$(df -k --output=avail /var/lib/postgresql | tail -1)" -gt "$Need" ] || { echo "disk below data x 1.2: use link mode with a snapshot"; exit 1; }
Stamp=$(date -u +%Y%m%dT%H%MZ)
sudo -u postgres pg_dumpall --globals-only -f "/var/backups/db/pre-upgrade-$Stamp-globals.sql"
sudo -u postgres pg_dump -Fc --no-owner -d app -f "/var/backups/db/pre-upgrade-$Stamp.dump"
sudo -u postgres pg_restore --list "/var/backups/db/pre-upgrade-$Stamp.dump" >/dev/null
pg_dropcluster --stop "$New" main
pg_upgradecluster -v "$New" -m upgrade "$Old" main
sudo -u postgres vacuumdb --all --analyze-in-stages --jobs "$(nproc)"
sudo -u postgres psql -d app -Atc 'SELECT count(*) FROM "Orders"'
pg_lsclusters
```

```sql
SELECT relname, last_analyze, last_autoanalyze
FROM pg_stat_user_tables
ORDER BY coalesce(last_analyze, last_autoanalyze) NULLS FIRST
LIMIT 10;
```

The lock is taken before anything stops, so a running deploy is never cut in half; `/var/backups/db` is the `postgres`-owned `700` directory from `devops/backups-restore.md`, and the globals file keeps roles and their grants. `pg_dropcluster` removes the empty cluster the package created, so the upgrade can take the name `main`; `pg_upgradecluster` moves the old cluster to another port and leaves it down. Start the app only after the counts match the rehearsal and the smoke test passes; then start the timers and run the first full base backup. Other setups: Docker clients upgrade with `pg_dump` into a new volume on the new image; managed Postgres keeps the rehearsal and analyze steps.

## Verify

- [ ] `[M]` The rehearsal log shows `pg_upgrade --check` clean and a measured duration.
- [ ] `[M]` `pg_lsclusters` shows the new major online on 5432 and the old one down.
- [ ] `[M]` `SELECT version()` from the app's health endpoint reports the new major; row counts of key tables match the pre-upgrade dump.
- [ ] `[S]` A full base backup of the new cluster exists and a test restore of it passes.
- [ ] `[S]` CI's Postgres service tag equals the new major.
- [ ] `[A]` Logical replication lag was 0 and sequences were synced before the switchover.

## Pitfalls

- **Skipping the analyze step** → slow site after a "successful" upgrade → analyze in stages before reopening.
- **Link mode without a snapshot** → no way back once the new cluster starts → snapshot first, or copy mode.
- **Old WAL archive reused** → backups that cannot restore → new stanza and a full backup.
- **OS and Postgres upgraded in one step without reindex** → silent index corruption on text → reindex after a glibc change.

## Related

`devops/postgres-ops.md` · `devops/backups-restore.md` · `devops/ci-cd.md` · `backend/data/migrations.md` · `devops/disaster-recovery-drill.md`
