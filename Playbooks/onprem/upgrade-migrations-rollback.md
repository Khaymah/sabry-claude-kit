# Upgrade, migrations and rollback on the client's server

- **Situation:** "how do we upgrade the client", "the migration failed halfway on their server", "roll back to the previous version", "client jumped three versions", a long data migration on a big database, "when can we have the maintenance window".
- **Skip when:** the migration runner's own details (`devops/migrations-in-deploy.md`); what a safe migration contains (`backend/data/migrations.md`); a hosted deploy (`practices/release-rollback.md`). This file is the on-prem upgrade command and its failure path.
- **Decision:** one command, `<product>ctl upgrade <bundle>`, runs the order in `onprem/INDEX.md` "Shared conventions": verify, disk rule, extract, `doctor`, maintenance on, stop `<product>.target`, backup after stop, migrate (core, then modules), switch `current`, start, `/healthz` plus a version check; any failure after the stop triggers an automatic rollback that always restores the pre-upgrade dump. Migrations are expand/contract so a later manual rollback can often be symlink-only. Names, timings and thresholds are defaults when the project has none; a verified backup before touching data and never leaving the server half-upgraded are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Small database: the sequence above, dump after stop and before migrate, rollback restores the dump, upgrade log kept |
| Standard | Production client: expand/contract, resumable background jobs, `--resume`/`--abort`, maintenance page, agreed window, health gates |
| Advanced | Large database (over 50 GB) or tight window: restore time measured, replica or snapshot rollback, dry-run on a copy of their data |

## Rules

### Minimum — always, never cut

- Sequence, each step logged with a timestamp to `/var/log/<product>/upgrade-<version>-<UTCstamp>.log`: `verify` by the installed ctl (`onprem/update-delivery-signing.md`) → disk rule → `extract` to `releases/<version>` → normalize modes (dirs `0755`, files `0644`, `bin/*` `0755`, whatever the umask) → `doctor` → `maintenance on` → `stop` (`<product>.target`) → `backup` → `migrate` → `switch` → `start` → `healthz` + version check → `maintenance off`.
- `upgrade`, `rollback` and `restore` run under `flock -n -E 75 /run/<product>/ops.lock` (`ctl` re-execs under flock(1); `/run/<product>` comes from tmpfiles.d); a second one exits `75` (`UPGRADE_IN_PROGRESS`) and changes nothing. The backup job takes the same lock.
- The bundle version is compared with the version `current` points at (not the running binary's `BuildInfo`): lower, or equal without `--reinstall`, is `DOWNGRADE_REFUSED`; an existing `releases/<version>` that differs is `RELEASE_DIR_CONFLICT` unless `--reinstall`.
- The new release's full `<product>ctl doctor` runs before anything stops and fails the upgrade on any `FAIL`: disk rule (check 13, sizes from the manifest), unsupported Postgres major (20), a journal ahead of the bundle (51), an installed version under `MinCoreUpgradeFrom` (70, `409 UPGRADE_PATH_UNSUPPORTED`, naming the version to step through first), a missing module (71). A failed `doctor` deletes the new release directory.
- Backup runs after `stop`, so no write can land after it: `pg_dump -Fc` to `/var/lib/<product>/backups/pre-<version>-<UTCstamp>.dump` plus a copy of `/etc/<product>/` without `secrets/` (they never change in an upgrade, and a plaintext copy would leak them; `onprem/onsite-backup-monitoring.md`), then `pg_restore --list` as a separate statement. A failed dump or an unreadable list aborts. No backup, no migration (`devops/backups-restore.md`). Right after it, `state.json` records `From`, `To` and the dump path, so `ctl rollback` restores even if `ctl` was killed after `stop` (the Minimum fallback; Standard adds `--resume`).
- The connection comes from `config.toml` and `secrets/db.migrator.pass` through a temporary `PGPASSFILE`; the password is never on argv or in an env var. Migrations run from the new release directory as `<product>_migrator`: core first, then each module whose `Status` is not `Uninstalled` in `DependsOn` order; each file is one transaction that also inserts its journal row, so a file is either fully applied and journaled or not at all (`devops/migrations-in-deploy.md`).
- The switch is `ln -sfn releases/<new> current.tmp && mv -T current.tmp current` (atomic); the previous release directory is never deleted by the upgrade.
- Health: within 120 s, `GET /healthz` returns `ok` three consecutive times 5 s apart and `<product>ctl status --json` reports the new version with the database and every enabled module `OK`; otherwise rollback.
- Automatic rollback always restores the pre-upgrade dump once migrations began (nothing was written since the backup): stop the target, switch `current` back, restore `/etc/<product>/` from the copy, `dropdb` and `createdb -O <product>_migrator` (the role has `CREATEDB`), re-apply the database-level ACLs that `pg_dump -Fc` without `-C` does not carry (`REVOKE CONNECT … FROM PUBLIC`, `GRANT CONNECT … TO <product>_app`, default privileges), then `pg_restore` into the empty database (never `--clean`). `pg_restore` may exit non-zero on warnings: record the status, run a sanity query, start the old release either way. Leave maintenance on until health passes; print the failed step and the log path. If the sanity query fails, exit with the manual runbook and keep the dump and logs untouched. Before migrations began, only restart the old release.

### Standard — adds

- A stale lock or a crash is handled by `<product>ctl upgrade --resume` or `--abort`, which read the last logged step; upgrade logs are kept 12 months.
- Migrations are expand/contract inside a minor: the new release only adds (nullable columns, new tables, new indexes, dual write); destructive steps (drop, `NOT NULL` backfilled, rename) ship in the next MAJOR (`backend/data/migrations.md`). Each migration is tagged `Kind: expand|contract` in the manifest.
- Manual `ctl rollback` after a successful upgrade: symlink-only (data written since is kept) only if every migration of that release is `Kind: expand`; otherwise it restores `pre-<version>-<UTCstamp>.dump`, prints that data written since is lost, and requires `--yes`. MAJORs run in a closed maintenance window for this reason.
- A data migration estimated over 5 minutes is not run inside the upgrade: it becomes a resumable background job (`MigrationJobs (Name, Cursor, Status, UpdatedAt)`, batches of 5,000 rows, restart from `Cursor`), and the release works with both shapes until the job reports `Done`; `<product>ctl doctor` lists jobs not finished.
- Maintenance page: `maintenance on` creates `/opt/<product>/maintenance.flag` (readable by Nginx, survives a reboot); Nginx serves a static `503` file with `Retry-After: 300` while it exists; `/healthz` and `ctl` calls bypass it (`devops/nginx-tls.md`).
- The window is agreed in writing with the client at least 3 working days ahead for MINOR and 10 for MAJOR, off-peak (Egypt: Thursday night or Friday morning, Africa/Cairo), with a named client contact on call and a rollback decision time (default: roll back if not healthy 60 minutes after start).
- `<product>ctl upgrade --dry-run <bundle>` runs verify and `doctor` and prints the plan, estimated downtime from the last backup duration, and any pending jobs, without changing anything.
- After success, the previous release stays for 2 further versions or 30 days (whichever is longer); `<product>ctl prune` removes older ones.

### Advanced — adds

- Restore time is measured with a rehearsal on a copy of the client's database once a quarter (`devops/disaster-recovery-drill.md`); if restore exceeds the agreed window, use a filesystem or LVM snapshot taken after stop, and roll back by reverting to it.
- With a replica, the upgrade promotes after health passes; the old primary is the instant rollback (`devops/postgres-replication-failover.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client on 2.9 upgrades to 4.1 | `doctor` fails with `UPGRADE_PATH_UNSUPPORTED` (70): step through 3.x first; nothing changed, new release dir deleted |
| `releases/4.1.0` exists but differs from the bundle | `RELEASE_DIR_CONFLICT`, nothing changed; `--reinstall` renames the old directory aside |
| Disk full during the dump | Backup fails after `stop`; rollback restarts the old release (no data touched), maintenance goes off |
| Migration 7 of 12 fails | Its transaction rolls back (files 1-6 are committed); rollback recreates the database from the dump and restores the old symlink; log shows migration name and error |
| `pg_restore` exits 1 on a warning during rollback | Status recorded, sanity query passes, the old release starts; the warning is in the log |
| Power cut, or `ctl` killed after `stop` | Standard: `upgrade --resume` (before `switch` it restarts the old release, after it runs the health check and decides) or `--abort`; Minimum: `ctl rollback` restores the dump; the maintenance flag keeps the 503 page until then |
| Health fails only for one module | Whole upgrade rolls back; a module is never left half-working (`onprem/module-lifecycle-data.md`) |
| Data at 100× (database 5 GB to 500 GB) | `pg_dump` hours and restore days: Advanced applies (snapshot or replica); long migrations are background jobs; `doctor` prints the estimate and the upgrade refuses a window shorter than it |
| Twice / parallel: two admins start `upgrade`, or the nightly backup fires during it | `flock` on the ops lock; the second exits `75` (verify: start two, nothing changes); the backup skips |

## Example — Standard, bash (systemd host)

```bash
#!/usr/bin/env bash
set -Eeuo pipefail
Product=acme
[ "${1:-}" = --locked ] && shift || exec flock -n -E 75 /run/$Product/ops.lock "$0" --locked "$@"
Bundle=$1
Etc=/etc/$Product
Stamp=$(date -u +%Y%m%dT%H%M%SZ)
Version=$(${Product}ctl verify "$Bundle")
exec > >(tee -a "/var/log/$Product/upgrade-$Version-$Stamp.log") 2>&1
Cfg() { awk -F' *= *' -v K="$1" '$1==K { gsub(/"/, "", $2); print $2; exit }' "$Etc/config.toml"; }
Host=$(Cfg db_host); Port=$(Cfg db_port); Db=$(Cfg db_name); Role=${Product}_migrator
export PGHOST=$Host PGPORT=$Port PGUSER=$Role
export PGPASSFILE=$(mktemp)
chmod 600 "$PGPASSFILE"
printf '%s:%s:*:%s:%s\n' "$Host" "$Port" "$Role" "$(cat "$Etc/secrets/db.migrator.pass")" > "$PGPASSFILE"
trap 'rm -f "$PGPASSFILE"' EXIT
Prev=$(readlink -f /opt/$Product/current)
Dump=/var/lib/$Product/backups/pre-$Version-$Stamp.dump
DbTouched=0
Switch() { ln -sfn "$1" /opt/$Product/current.tmp && mv -T /opt/$Product/current.tmp /opt/$Product/current; }

Healthy() {
  local Want=$1 End=$((SECONDS + 120)) Ok=0
  while [ $SECONDS -lt $End ]; do
    if curl -fsS "http://127.0.0.1:$(Cfg http_port)/healthz" | jq -e '.status=="ok"' >/dev/null &&
       ${Product}ctl status --json | jq -e --arg V "$Want" '.version==$V' >/dev/null; then Ok=$((Ok + 1)); else Ok=0; fi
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
    tar -C / -xf "$Dump.etc.tar"
    dropdb --if-exists "$Db"
    createdb -O "$Role" "$Db"
    printf 'REVOKE CONNECT ON DATABASE %s FROM PUBLIC;\nGRANT CONNECT ON DATABASE %s TO %s_app;\n' "$Db" "$Db" "$Product" | psql -q -d postgres
    printf 'ALTER DEFAULT PRIVILEGES FOR ROLE %s IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %s_app;\n' "$Role" "$Product" | psql -q -d "$Db"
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

Step=extract;     New=$(${Product}ctl extract "$Bundle")
Step=doctor;      "$New/bin/${Product}ctl" doctor || { rm -rf "$New"; exit 1; }
trap Rollback ERR
Step=maintenance; ${Product}ctl maintenance on
Step=stop;        systemctl stop $Product.target
Step=backup;      pg_dump -Fc "$Db" -f "$Dump"
Step=verify-dump; pg_restore --list "$Dump" >/dev/null
tar -C / --exclude="etc/$Product/secrets" -cf "$Dump.etc.tar" "etc/$Product"
DbTouched=1
Step=migrate;     "$New/bin/${Product}ctl" migrate --core --modules
Step=switch;      Switch "$New"
Step=start;       systemctl start $Product.target
Step=health;      Healthy "$(basename "$New")"
trap - ERR
${Product}ctl maintenance off
echo UPGRADE_OK
```

The real `<product>ctl` is the same sequence in TypeScript with the steps as named functions, so `--resume` can read the last logged step; `extract` also normalizes modes. A failure before `DbTouched=1` only restarts the old release; the database is recreated from the dump only once migrations began.

## Verify

- [ ] `[M]` Kill the migration mid-run on a test copy: the old release serves again, the data equals the pre-upgrade dump (no table from the failed migration remains), the app role can write, and the log names the failed step.
- [ ] `[M]` Upgrade with a full disk: `doctor` refuses, the site is untouched. Make `pg_dump` fail (revoke connect): the upgrade aborts, the old release restarts, no migration ran.
- [ ] `[M]` Kill `ctl` right after `stop`: `ctl rollback` restores the old release and the dump.
- [ ] `[S]` An upgrade from below `MinCoreUpgradeFrom` exits `UPGRADE_PATH_UNSUPPORTED`, changes nothing and leaves no new release directory.
- [ ] `[S]` `ctl rollback` on an expand-only release switches the symlink and keeps newer rows; on a release with a `contract` migration it asks for `--yes` and restores the dump.
- [ ] `[S]` `--dry-run` prints the plan and downtime estimate and writes nothing.
- [ ] `[A]` The quarterly rehearsal records restore time under the agreed window.

## Pitfalls

- **Dumping before `stop`, or `pg_dump … && pg_restore --list` under `set -e`** → writes lost, or a failed dump does not abort → dump after stop, two separate statements.
- **`pg_restore --clean --if-exists` as rollback** → objects from committed migrations stay → drop and recreate the database, then restore.
- **Switching the symlink before migrations finish** → new code on an old schema, or the reverse → switch only after migrations pass.
- **Rollback that restores the DB but forgets `/etc/<product>/` or the ACL re-apply** → old code reads new config keys, or the app role cannot connect → copy config (without `secrets/`) with the dump.
- **Long backfill inside the upgrade** → hours of downtime, a timeout kills it halfway → resumable background job.
- **Deleting the previous release after success** → the next incident has nothing to switch to → keep two versions or 30 days.

## Related

`onprem/update-delivery-signing.md` · `onprem/versioning-release-channels.md` · `onprem/release-bundle-installer.md` · `onprem/module-lifecycle-data.md` · `onprem/onsite-backup-monitoring.md` · `onprem/diagnostics-support-bundle.md` · `devops/migrations-in-deploy.md` · `devops/backups-restore.md` · `devops/disaster-recovery-drill.md` · `practices/release-rollback.md` · `backend/data/migrations.md` · `backend/data/large-table-migrations.md`
