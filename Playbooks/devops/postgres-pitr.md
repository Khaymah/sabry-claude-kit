# Point-in-time recovery with pgBackRest

- **Situation:** "restore the database to yesterday 3 pm", a bug or a wrong `DELETE` wiped rows, "how far back can we go", setting up WAL archiving and pgBackRest, `archive_command` failing, a restore to a moment for one tenant.
- **Skip when:** managed Postgres with the provider's PITR enabled (use its restore-to-time into a new instance; the side-instance and tenant rules below still apply); nightly dumps only with an agreed 24-hour RPO (`devops/backups-restore.md` owns dumps, encryption of dumps and the monthly drill).
- **Decision:** pgBackRest with one stanza named `app` archives every WAL segment to an encrypted repository in a versioned bucket at another provider, takes a weekly full and daily differential backup from systemd timers, and every point-in-time restore goes into a separate side cluster (never over production), from which only the needed rows are copied back under the tenant filter.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Nightly dumps are enough (RPO 24 h): this file does not apply yet |
| Standard | Paying client or RPO under a day: WAL archiving, weekly full + daily diff, `archive_timeout`, archiver alerts, PITR rehearsed twice a year |
| Advanced | Big database or tight RTO: asynchronous archiving, restore from a standby's backups, second repository in another region, object-lock bucket |

## Rules

### Minimum — always, never cut (once PITR is promised)

- Archive settings live in `/etc/postgresql/17/main/conf.d/20-archive.conf`, never in `ALTER SYSTEM`: `postgresql.auto.conf` is copied by every restore and would make a side cluster archive into the production repository.
- `archive_command = 'pgbackrest --stanza=app archive-push %p'`, `archive_mode = on`, `wal_level = replica`, `archive_timeout = 60`, so a quiet night still ships a segment every minute and the RPO stays near one minute.
- The repository is encrypted (`repo1-cipher-type=aes-256-cbc`); `/etc/pgbackrest/pgbackrest.conf` is `postgres:postgres` mode `600` because it holds the cipher pass and the bucket key. The cipher pass is also in the owner's password manager: without it the repository is unreadable.
- pgBackRest needs read and delete on its own bucket path (expiry deletes old backups and WAL), so the write-only rule of `devops/backups-restore.md` cannot hold for it: the bucket has versioning with noncurrent versions kept 30 days, and the age-encrypted nightly dump stays as the copy the server cannot read or delete.
- A restore never targets the production data directory. It goes into a new cluster on another port (or another machine), started with archiving off, and is dropped when done.
- Target times are UTC with an explicit offset (`2026-12-02 12:59:00+00`); a Cairo wall-clock time is converted for that date (`backend/data/time-zones.md`), never with a fixed `+02:00`.
- The PITR window starts at the end of the oldest full backup kept: with 4 weekly fulls it moves between 3 and 4 weeks, so the client is told "3 weeks"; it is written in the project memory.

### Standard — adds

- Weekly full (Friday 01:15 UTC) and daily differential backups as `postgres` from systemd timers with `OnFailure` and a success heartbeat (`devops/cron-systemd-timers.md`).
- Alerts: `pg_stat_archiver.failed_count` rising, `last_archived_time` older than 10 minutes, `pg_wal` above 20% of the disk (`devops/monitoring-logs.md`).
- `pgbackrest --stanza=app check` after every config change and in the monthly drill; `pgbackrest info` output saved to the drill notes with the restore time.
- Twice a year, restore to "10 minutes ago" into the side cluster and compare the latest rows of `Orders` with production.

### Advanced — adds

- `archive-async=y` with a `spool-path` when WAL volume makes synchronous pushes lag.
- Backups taken from the standby (`backup-standby=y`, `devops/postgres-replication-failover.md`) to keep load off the primary.
- `repo2` in a second provider; object lock on the main repository.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Target time older than the oldest full backup kept | No backup set ended before the target, so the restore cannot reach it (PostgreSQL refuses a stop point before the backup's consistency point); the answer is "outside the 3-week window", never a newer state passed off as that time |
| Target time later than the last archived WAL | PostgreSQL 13+ stops with `recovery ended before configured recovery target was reached`; pick a time before `last_archived_time` |
| Cairo time `00:30` on the night clocks fall back (the hour repeats) | Ambiguous: take the UTC instant from the audit log or app logs (`CreatedAt` is UTC) instead of converting a wall clock |
| Side cluster starts and tries to push WAL into the production stanza | Restore runs with `--archive-mode=off` and archive settings are only in `/etc`, so it never archives; checked with `SHOW archive_mode` before any work |
| Rows wrong for one tenant only | Restore to the side cluster, export only `WHERE "TenantId" = $1` rows, apply to production in one transaction; other tenants' data is never touched or exported |
| Attacker with the server's bucket key deletes the repository | Versioned bucket keeps noncurrent objects 30 days; the separate age dump is still there; rotate the key, then run a new full backup |
| `archive-push` fails for 3 hours (bucket unreachable) | WAL piles up in `pg_wal`, the archiver alert fires; never delete files in `pg_wal` by hand (`devops/disk-full-runbook.md`), fix the bucket and archiving catches up |
| Data at 100×: 200 GB database, restore must fit a 4-hour RTO | `process-max=4`, zstd compression, daily differentials so little WAL is replayed; restore on a separate machine with fast disk, time recorded in the drill |
| Twice / parallel: a manual backup starts while the timer's backup runs | pgBackRest holds one backup lock per stanza: the second `backup` exits non-zero with a lock error and touches nothing; run it again after the first ends |
| Rows deleted at 15:00 were re-created by users at 16:00 | Copy back with `ON CONFLICT ("Id") DO NOTHING`, list the conflicting ids for the owner to decide; never overwrite newer rows silently |

## Example — Standard, Ubuntu 24.04, PostgreSQL 17

```ini
[global]
repo1-type=s3
repo1-s3-endpoint=s3.eu-central-003.backblazeb2.com
repo1-s3-bucket=app-pgbackrest
repo1-s3-region=eu-central-003
repo1-s3-key=REPLACE
repo1-s3-key-secret=REPLACE
repo1-path=/app
repo1-retention-full=4
repo1-cipher-type=aes-256-cbc
repo1-cipher-pass=REPLACE
compress-type=zst
process-max=2
start-fast=y
log-level-console=info

[app]
pg1-path=/var/lib/postgresql/17/main
```

```
archive_mode = on
archive_command = 'pgbackrest --stanza=app archive-push %p'
archive_timeout = 60
wal_level = replica
```

```bash
set -euo pipefail
umask 077
Target="$1"
TenantId="$2"
[[ "$Target" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}\ [0-9]{2}:[0-9]{2}:[0-9]{2}\+00$ ]] || { echo "target must be UTC like 2026-12-02 12:59:00+00"; exit 1; }
[[ "$TenantId" =~ ^[0-9a-f-]{36}$ ]] || { echo "bad tenant id"; exit 1; }
pg_createcluster --port 5433 17 pitr
echo manual > /etc/postgresql/17/pitr/start.conf
sudo -u postgres find /var/lib/postgresql/17/pitr -mindepth 1 -delete
sudo -u postgres pgbackrest --stanza=app --pg1-path=/var/lib/postgresql/17/pitr \
  --type=time --target="$Target" --target-action=promote --archive-mode=off restore
pg_ctlcluster 17 pitr start
[ "$(sudo -u postgres psql -p 5433 -Atc 'show archive_mode')" = "off" ]
sudo -u postgres psql -p 5433 -d app -v ON_ERROR_STOP=1 -v Tenant="$TenantId" -At > /root/pitr-orders.csv <<'SQL'
COPY (SELECT * FROM "Orders" WHERE "TenantId" = :'Tenant') TO STDOUT WITH (FORMAT csv, HEADER)
SQL
```

Convert a Cairo time first: `date -u -d 'TZ="Africa/Cairo" 2026-12-02 14:59' '+%F %T+00'`. The CSV is loaded into a temporary table on production and merged with `INSERT … SELECT … ON CONFLICT ("Id") DO NOTHING` inside one transaction, under the same tenant filter. When done: `pg_dropcluster 17 pitr --stop` and remove `/root/pitr-orders.csv` (written under `umask 077`, root only). The bucket values in the config are placeholders; real ones come from the password manager. Other stacks: `wal-g` (`wal-g wal-push %p`, `wal-g backup-fetch` with `recovery_target_time`) follows the same side-cluster rule; managed Postgres restores to a new instance by time.

## Verify

- [ ] `[S]` `pgbackrest --stanza=app check` passes; `pgbackrest info` lists 4 fulls and recent diffs.
- [ ] `[S]` `select failed_count, last_archived_time from pg_stat_archiver` shows a flat count and a time under 2 minutes old.
- [ ] `[S]` Insert a marker row, wait 2 minutes, delete it; PITR to between the two shows the row on port 5433 and `archive_mode` is `off`.
- [ ] `[S]` `grep -i archive /var/lib/postgresql/17/main/postgresql.auto.conf` prints nothing.
- [ ] `[A]` A restore from `repo2` succeeds with `repo1` made unreachable.

## Pitfalls

- **Restoring over the production data directory "to go back"** → every write since the target is lost for every tenant → side cluster, copy rows back.
- **Archive settings through `ALTER SYSTEM`** → a restored copy archives into the live stanza → `conf.d` file.
- **No `archive_timeout`** → on a quiet database the last hour sits unarchived → `archive_timeout = 60`.
- **Cipher pass only in the config file** → the server dies, the repository is unreadable → password manager.

## Related

`devops/backups-restore.md` · `devops/disaster-recovery-drill.md` · `devops/postgres-replication-failover.md` · `devops/disk-full-runbook.md` · `backend/data/time-zones.md` · `backend/data/multi-tenancy.md`
