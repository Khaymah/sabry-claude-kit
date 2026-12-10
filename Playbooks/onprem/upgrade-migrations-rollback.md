# Upgrade, migrations and rollback on the client's server

- **Situation:** "how do we upgrade the client", "the migration failed halfway on their server", "roll back to the previous version", "client jumped three versions", a long data migration on a big database, "when can we have the maintenance window".
- **Skip when:** the migration runner's own details (`devops/migrations-in-deploy.md`); what a safe migration contains (`backend/data/migrations.md`); a hosted deploy (`practices/release-rollback.md`). This file is the on-prem upgrade command and its failure path.
- **Decision:** one command, `<product>ctl upgrade <bundle>`, runs the order in `onprem/INDEX.md` "Shared conventions": verify, extract, `doctor`, maintenance on, stop `<product>.target`, backup after stop, migrate (core, then modules), switch `current`, start, `/healthz` plus a version check; any failure after the stop triggers an automatic rollback (switch back, restore into a recreated database, start). Migrations are expand/contract so code can roll back within a minor. Names, timings and thresholds are defaults when the project has none; a verified backup before touching data and never leaving the server half-upgraded are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Small database: the sequence above, dump after stop and before migrate, rollback restores the dump, upgrade log kept |
| Standard | Production client: expand/contract, resumable background jobs, `--resume`/`--abort`, maintenance page, agreed window, health gates |
| Advanced | Large database (over 50 GB) or tight window: restore time measured, replica or snapshot rollback, dry-run on a copy of their data |

## Rules

### Minimum — always, never cut

- Sequence, each step logged with a timestamp to `/var/log/<product>/upgrade-<version>-<UTC>.log`: `verify` (`onprem/update-delivery-signing.md`) → `extract` → `doctor` → `maintenance on` → `stop` (`<product>.target`) → `backup` → `migrate` → `switch` → `start` → `healthz` + version check → `maintenance off`.
- `upgrade`, `rollback` and `restore` take `flock /run/<product>/ops.lock`; a second one exits `75` (`UPGRADE_IN_PROGRESS`) and changes nothing. The backup job takes the same lock.
- `<product>ctl doctor` of the new release runs before anything changes and fails the upgrade on any `FAIL`: free space on the `/var/lib` volume under 2 × the DB size + 2 × the bundle size, an unsupported Postgres major, a DB migration journal ahead of the bundle, a missing required module version, or an installed version under `minCoreUpgradeFrom` in the manifest (`409 UPGRADE_PATH_UNSUPPORTED`, naming the version to step through first).
- Backup runs after `stop`, so no write can land after it: `pg_dump -Fc` of the product database to `/var/lib/<product>/backups/pre-<version>.dump` plus a copy of `/etc/<product>/`, then `pg_restore --list` as a separate statement. A failed dump or an unreadable list aborts. No backup, no migration (`devops/backups-restore.md`).
- The connection comes from `config.toml` and `secrets/db.pass` through a temporary `PGPASSFILE` built inside the script; the password is never on argv or in an env var. Migrations run from the new release directory as `<product>_migrator`: core first, then each enabled module in `DependsOn` order, one transaction per migration folder (`devops/migrations-in-deploy.md`).
- The switch is `ln -sfn releases/<new> current.tmp && mv -T current.tmp current` (atomic); the previous release directory is never deleted by the upgrade.
- Health: within 120 s, `GET /healthz` returns `ok` three consecutive times 5 s apart and `<product>ctl status --json` reports the new version with the database and every enabled module `OK`; otherwise rollback.
- Automatic rollback: stop the target, switch `current` back, and when migrations began, `dropdb` and `createdb` as the migrator and `pg_restore` the dump into the empty database (never `--clean`, which keeps objects created by committed migrations). `pg_restore` may exit non-zero on warnings: record the status, run a sanity query, and start the old release either way. Leave maintenance on until health passes; print the failed step and the log path. If the sanity query fails, exit with the manual runbook and keep the dump and logs untouched.

### Standard — adds

- A stale lock or a crash is handled by `<product>ctl upgrade --resume` or `--abort`, which read the last logged step; upgrade logs are kept 12 months.
- Migrations are expand/contract inside a minor: the new release only adds (nullable columns, new tables, new indexes, dual write); destructive steps (drop, `NOT NULL` backfilled, rename) ship in the next MAJOR, so the previous code still runs on the new schema and a code-only rollback needs no restore (`backend/data/migrations.md`).
- Rollback chooses by what ran: if only expand migrations ran, switch back the symlink and keep the data written since; if a MAJOR contract step ran, restore the dump and accept the loss of data written after the backup, which is why MAJORs run in a closed maintenance window.
- A data migration estimated over 5 minutes is not run inside the upgrade: it becomes a resumable background job (`MigrationJobs (Name, Cursor, Status, UpdatedAt)`, batches of 5,000 rows, restart from `Cursor`), and the release works with both shapes until the job reports `Done`; `<product>ctl doctor` lists jobs not finished.
- Maintenance page: Nginx serves a static `503` file with a `Retry-After: 300` header while `maintenance on`; `/healthz` and `ctl` calls bypass it (`devops/nginx-tls.md`).
- The window is agreed in writing with the client at least 3 working days ahead for MINOR and 10 for MAJOR, off-peak (Egypt: Thursday night or Friday morning, Africa/Cairo), with a named client contact on call and a rollback decision time (default: roll back if not healthy 60 minutes after start).
- `<product>ctl upgrade --dry-run <bundle>` runs verify and `doctor` and prints the plan, estimated downtime from the last backup duration, and any pending jobs, without changing anything.
- After success, the previous release stays for 2 further versions or 30 days (whichever is longer); `<product>ctl prune` removes older ones.

### Advanced — adds

- Restore time is measured with a rehearsal on a copy of the client's database once a quarter (`devops/disaster-recovery-drill.md`); if restore exceeds the agreed window, use a filesystem or LVM snapshot taken after stop, and roll back by reverting to it.
- With a replica, the upgrade promotes after health passes; the old primary is the instant rollback (`devops/postgres-replication-failover.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client on 2.9 upgrades to 4.1 | `doctor` fails with `UPGRADE_PATH_UNSUPPORTED`: step through 3.x first; nothing changed |
| Disk full during the dump | Backup fails after `stop`; rollback restarts the old release (no data touched), maintenance goes off |
| Migration 7 of 12 fails | Transaction of that folder rolls back; rollback recreates the database from the dump and restores the old symlink; log shows migration name and error |
| `pg_restore` exits 1 on a warning during rollback | Status recorded, sanity query passes, the old release starts; the warning is in the log |
| Power cut mid-upgrade | Standard: `upgrade --resume` reads the log; before `switch` it restarts the old release, after it runs the health check and decides |
| Health fails only for one module | Whole upgrade rolls back; a module is never left half-working (`onprem/module-lifecycle-data.md`) |
| Data at 100× (database 5 GB to 500 GB) | `pg_dump` hours and restore days: Advanced applies (snapshot or replica); long migrations are background jobs; `doctor` prints the estimate and the upgrade refuses a window shorter than it |
| Twice / parallel: two admins start `upgrade`, or the nightly backup fires during it | `flock` on the ops lock; the second exits `75` (verify: start two, nothing changes); the backup skips |

## Example — Standard, bash (systemd host)

```bash
#!/usr/bin/env bash
set -Eeuo pipefail
Product=acme
Bundle=$1
Etc=/etc/$Product
Stamp=$(date -u +%Y%m%dT%H%M%S)
exec > >(tee -a "/var/log/$Product/upgrade-$Stamp.log") 2>&1
exec 9>/run/$Product/ops.lock
flock -n 9 || { echo UPGRADE_IN_PROGRESS; exit 75; }

Cfg() { awk -F' *= *' -v K="$1" '$1==K { gsub(/"/, "", $2); print $2; exit }' "$Etc/config.toml"; }
Host=$(Cfg db_host); Port=$(Cfg db_port); Db=$(Cfg db_name); Role=${Product}_migrator
export PGHOST=$Host PGPORT=$Port PGUSER=$Role
Pass=$(cat "$Etc/secrets/db.pass")
export PGPASSFILE=$(mktemp)
chmod 600 "$PGPASSFILE"
printf '%s:%s:*:%s:%s
' "$Host" "$Port" "$Role" "$Pass" > "$PGPASSFILE"
trap 'rm -f "$PGPASSFILE"' EXIT

Prev=$(readlink -f /opt/$Product/current)
Dump=/var/lib/$Product/backups/pre-$Stamp.dump
DbTouched=0

Switch() { ln -sfn "$1" /opt/$Product/current.tmp && mv -T /opt/$Product/current.tmp /opt/$Product/current; }

Healthy() {
  local Want=$1 End=$((SECONDS + 120)) Ok=0
  while [ $SECONDS -lt $End ]; do
    if curl -fsS "http://127.0.0.1:$(Cfg http_port)/healthz" | jq -e '.status=="ok"' >/dev/null       && ${Product}ctl status --json | jq -e --arg V "$Want" '.version==$V' >/dev/null; then Ok=$((Ok + 1)); else Ok=0; fi
    [ $Ok -ge 3 ] && return 0
    sleep 5
  done
  return 1
}

Rollback() {
  trap - ERR
  set +e
  echo "ROLLBACK from step ${Step:-unknown}"
  systemctl stop $Product.target
  Switch "$Prev"
  if [ "$DbTouched" = 1 ]; then
    dropdb --if-exists "$Db"
    createdb -O "$Role" "$Db"
    pg_restore -d "$Db" "$Dump"
    RestoreStatus=$?
    Rows=$(psql -tA -d "$Db" -c "select count(*) from information_schema.tables where table_schema not in ('pg_catalog','information_schema')")
    echo "pg_restore exit $RestoreStatus, tables $Rows"
    [ "${Rows:-0}" -gt 0 ] || { echo "RESTORE_FAILED: run the manual runbook"; exit 1; }
  fi
  systemctl start $Product.target
  Healthy "$(basename "$Prev")" && ${Product}ctl maintenance off
  exit 1
}

Step=verify;      ${Product}ctl verify "$Bundle"
Step=extract;     New=$(${Product}ctl extract "$Bundle")
Step=doctor;      "$New/bin/${Product}ctl" doctor
trap Rollback ERR
Step=maintenance; ${Product}ctl maintenance on
Step=stop;        systemctl stop $Product.target
Step=backup;      pg_dump -Fc "$Db" -f "$Dump"
Step=verify-dump; pg_restore --list "$Dump" >/dev/null
cp -a "$Etc" "$Dump.etc"
DbTouched=1
Step=migrate;     "$New/bin/${Product}ctl" migrate --core --modules
Step=switch;      Switch "$New"
Step=start;       systemctl start $Product.target
Step=health;      Healthy "$(basename "$New")"
trap - ERR
${Product}ctl maintenance off
echo UPGRADE_OK
```

The real `<product>ctl` is the same sequence in TypeScript with the steps as named functions, so `--resume` can read the last logged step. A failure before `DbTouched=1` only restarts the old release; the database is recreated from the dump only once migrations began.

## Verify

- [ ] `[M]` Kill the migration mid-run on a test copy: the old release serves again, the data equals the pre-upgrade dump (no table from the failed migration remains), and the log names the failed step.
- [ ] `[M]` Upgrade with a full disk: `doctor` refuses; the running site is untouched.
- [ ] `[M]` Make `pg_dump` fail (revoke connect): the upgrade aborts, the old release restarts, no migration ran.
- [ ] `[S]` An upgrade from below `minCoreUpgradeFrom` exits `UPGRADE_PATH_UNSUPPORTED` and changes nothing.
- [ ] `[S]` A code-only rollback (symlink switch) on an expand-only release boots against the new schema.
- [ ] `[S]` `--dry-run` prints the plan and downtime estimate and writes nothing.
- [ ] `[A]` The quarterly rehearsal records restore time under the agreed window.

## Pitfalls

- **Dumping before `stop`, or `pg_dump … && pg_restore --list` under `set -e`** → writes lost, or a failed dump does not abort → dump after stop, two separate statements.
- **`pg_restore --clean --if-exists` as rollback** → objects from committed migrations stay → drop and recreate the database, then restore.
- **Switching the symlink before migrations finish** → new code on an old schema, or the reverse → switch only after migrations pass.
- **Rollback that restores the DB but forgets `/etc/<product>/`** → old code reads new config keys → copy config with the dump.
- **Long backfill inside the upgrade** → hours of downtime, a timeout kills it halfway → resumable background job.
- **Destructive migration in a MINOR** → code rollback impossible without data loss → contract steps only in a MAJOR window.
- **Deleting the previous release after success** → the next incident has nothing to switch to → keep two versions or 30 days.

## Related

`onprem/update-delivery-signing.md` · `onprem/versioning-release-channels.md` · `onprem/release-bundle-installer.md` · `onprem/module-lifecycle-data.md` · `onprem/onsite-backup-monitoring.md` · `onprem/diagnostics-support-bundle.md` · `devops/migrations-in-deploy.md` · `devops/backups-restore.md` · `devops/disaster-recovery-drill.md` · `practices/release-rollback.md` · `backend/data/migrations.md` · `backend/data/large-table-migrations.md`
