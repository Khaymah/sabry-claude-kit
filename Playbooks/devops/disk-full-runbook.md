# Disk full: the runbook

- **Situation:** "No space left on device", Postgres stopped with `could not write`, the deploy fails at unpack, the 90% disk alert at 3 am, `df` says 100% but `du` finds nothing, free space exists but files cannot be created.
- **Skip when:** setting up the alerts and log caps that prevent this (`devops/monitoring-logs.md`); a managed database whose storage autoscales (the app server can still fill up).
- **Decision:** free space in a fixed order that never touches data (journal, old releases, package cache, rotated logs, temp files), never delete anything inside the Postgres data directory or `pg_wal`, restart only what crashed, then find and fix the cause the same day so the alert cannot repeat for the same reason.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any server: the safe order below, the never-delete list, root cause noted |
| Standard | Paying client: a 2 GB ballast file, triage script in the repo, WAL and inode checks in the monitor, a short postmortem |
| Advanced | Large or growing data: separate volumes for `/var/lib/postgresql` and uploads, uploads moved to object storage, volume resize procedure tested |

## Rules

### Minimum — always, never cut

- Never delete files in `/var/lib/postgresql/*/main/` (and never in `pg_wal`): it corrupts the database. WAL piles up for a reason (failing archive, abandoned replication slot, long transaction); fix the reason and Postgres removes WAL itself at the next checkpoint.
- Never delete a release that a slot or the worker's `current` symlink points at (`readlink -f /srv/app/slots/* /srv/app/current`), uploads, backups not yet confirmed off-server, or anything under `/etc`.
- Confirm first: `df -h` (bytes) and `df -i` (inodes). Inode exhaustion with free bytes is a different fix (millions of small files).
- Safe order: `journalctl --vacuum-size=200M`, old releases beyond the last 5 (keeping the live and previous ones), `apt-get clean`, rotated and compressed logs (`*.gz`, `*.1`), app temp files older than a day.
- Find big directories on one filesystem only: `du -xh --max-depth=1 / | sort -h` and descend; `-x` keeps it off other mounts.
- A deleted file still open by a process keeps its space: `lsof +L1` finds it; restart that process or truncate through `/proc/<pid>/fd/<n>`, never just delete again.
- After space is back: `systemctl status postgresql` and the app units; start what stopped; Postgres runs crash recovery by itself; then check `/ready` (it runs `SELECT 1`; `/health` passes with Postgres down).

### Standard — adds

- A 2 GB ballast file (`fallocate -l 2G /var/ballast`) created at provisioning; deleting it is the first move when the disk is at 100%, which buys room to work. Recreate it after the fix.
- The triage script below lives in the repo and is copied to `/usr/local/sbin/disk-triage`; it only reports, it deletes nothing.
- The monitor also alerts on `pg_wal` size above 2 GB and on `pg_stat_archiver.failed_count` rising (`devops/backups-restore.md`).
- Root cause is written down in a short postmortem (`practices/incident-postmortem.md`) with one prevention action.

### Advanced — adds

- Postgres data and uploads on their own volumes, so a log flood cannot stop the database and uploads cannot fill the root disk.
- User uploads in object storage with per-tenant quotas (`backend/files/uploads.md`); the VPS disk holds only code, logs and the database.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `df` shows 100%, `du` totals far less | `lsof +L1` shows a deleted log still held by a process; restart it (or truncate the fd), space returns at once |
| `df -h` shows space but `touch` fails | `df -i` at 100%: find the directory with most files (`find / -xdev -type d -size +1M`), usually sessions or cache files; delete by age with `find … -mmin +N -delete` |
| `pg_wal` is 40 GB | `SELECT * FROM pg_stat_archiver` and `pg_replication_slots`: fix the failing `archive_command` or drop the abandoned slot after confirming nothing uses it; never `rm` WAL files |
| Postgres crashed with `PANIC: could not write to file` | Free space by the safe order, `systemctl start postgresql`, crash recovery replays WAL; no `pg_resetwal`, ever |
| Attacker or a buggy client uploads 10,000 files of 50 MB | Nginx `client_max_body_size` and the app's per-user and per-tenant upload quota reject them (`413`, quota error); the cleanup deletes the attacker's files by `TenantId` and `UserId` from the database rows, never by guessing paths |
| A local `pg_dump` from a backup job filled the disk | Backups stream to the bucket (`pg_dump … | age | rclone rcat`) or the local file is removed after upload; the job checks free space first |
| Data at 100×: 5 million files in `shared/tmp` | `find /srv/app/shared/tmp -xdev -type f -mmin +1440 -delete` under `ionice -c3`; never `rm *` (argument list too long) or a shell loop; runs in minutes |
| Twice / parallel: two people clean the disk at the same time | One incident owner runs commands; others read. The never-delete list stops the worst mistakes either way |
| Deploy fails at unpack with 1 GB free | The deploy checks for 2 GB free before starting and aborts with the old release still live (`devops/deploy-zero-downtime.md`) |
| Disk alert again a week later, same cause | The postmortem's prevention action was not done; it becomes the top item, not another manual cleanup |

## Example — Standard, triage script

```bash
#!/usr/bin/env bash
set -euo pipefail
echo "== bytes and inodes"
df -h -x tmpfs -x devtmpfs
df -i -x tmpfs -x devtmpfs
echo "== largest top-level directories on /"
du -xh --max-depth=1 / 2>/dev/null | sort -h | tail -12
echo "== deleted files still open"
lsof -nP +L1 2>/dev/null | awk 'NR==1 || $7 > 104857600' | head -20
echo "== journal"
journalctl --disk-usage
echo "== postgres wal and slots"
du -sh /var/lib/postgresql/*/main/pg_wal 2>/dev/null || true
sudo -u postgres psql -Atc "SELECT slot_name, active, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) FROM pg_replication_slots" 2>/dev/null || true
sudo -u postgres psql -Atc "SELECT failed_count, last_failed_time FROM pg_stat_archiver" 2>/dev/null || true
echo "== releases"
ls -1dt /srv/app/releases/* | head -10
readlink -f /srv/app/slots/* /srv/app/current
echo "== ballast"
ls -lh /var/ballast 2>/dev/null || echo "no ballast file"
```

Then free space in the safe order:

```bash
sudo rm -f /var/ballast
sudo journalctl --vacuum-size=200M
sudo apt-get clean
sudo find /var/log -xdev -type f \( -name '*.gz' -o -name '*.[0-9]' \) -mtime +7 -delete
sudo systemctl start app-prune.service
```

`app-prune` keeps the live and rollback releases (`devops/cron-systemd-timers.md`). Other setups: on Docker hosts add `docker system df` to triage and `docker image prune -a --filter until=168h` to the safe list; never `docker volume prune`, it deletes database volumes.

## Verify

- [ ] `[M]` The never-delete list is in the project runbook next to the safe order.
- [ ] `[M]` On staging, fill the disk with `fallocate` to 100%: following the runbook brings the app back without touching `pg_wal`.
- [ ] `[S]` `/var/ballast` exists on every production server.
- [ ] `[S]` The monitor alerts when `pg_wal` passes 2 GB (test by pausing archiving on staging).
- [ ] `[A]` `findmnt /var/lib/postgresql` shows its own volume.

## Pitfalls

- **`rm` in `pg_wal` to get space** → database cannot start → fix archive or slot, never delete WAL.
- **Deleting a log that a process holds open** → no space returns → restart or truncate the fd.
- **`docker volume prune` or `rm -rf releases/*` in panic** → data or rollback target gone → the safe order only.
- **Cleaning without a cause** → the same alert next week → postmortem with one prevention action.

## Related

`devops/monitoring-logs.md` · `devops/postgres-ops.md` · `devops/backups-restore.md` · `devops/cron-systemd-timers.md` · `backend/files/uploads.md` · `practices/incident-postmortem.md`
