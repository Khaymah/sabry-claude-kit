# Upgrade, migrations and rollback on the client's server

- **Situation:** "how do we upgrade the client", "the migration failed halfway on their server", "roll back to the previous version", "client jumped three versions", a long data migration on a big database, "when can we have the maintenance window".
- **Skip when:** the migration runner's own details (`devops/migrations-in-deploy.md`); what a safe migration contains (`backend/data/migrations.md`); a hosted deploy (`practices/release-rollback.md`). This file is the on-prem upgrade command and its failure path.
- **Decision:** one command, `<product>ctl upgrade <bundle>`, runs a fixed sequence: verify, preflight, backup, maintenance page, stop, migrate (core, then modules), switch `current`, start, health check; any failure after the backup triggers automatic rollback to the previous release and a restore of the pre-upgrade dump. Migrations are expand/contract so code can roll back within a minor. Names, timings and thresholds are defaults when the project has none; backup before touching data and never leaving the server half-upgraded are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Small database: the sequence above, dump before migrate, rollback restores the dump, upgrade log kept |
| Standard | Production client: preflight path check, expand/contract, resumable background jobs, maintenance page, agreed window, health gates |
| Advanced | Large database (over 50 GB) or tight window: restore time measured, replica or snapshot rollback, dry-run on a copy of their data |

## Rules

### Minimum — always, never cut

- Sequence, each step logged with a timestamp to `/var/log/<product>/upgrade-<version>-<UTC>.log` (kept 12 months): `verify` (`onprem/update-delivery-signing.md`) → `preflight` → `backup` → `maintenance on` → `stop` → `migrate` → `switch` → `start` → `health` → `maintenance off`.
- Preflight fails before anything changes when: free disk is under 2× the database size plus bundle size, the DB is not the supported Postgres major, the DB migration journal is ahead of the bundle, a required module version is missing, or the installed version is under `minCoreUpgradeFrom` in the manifest (`409 UPGRADE_PATH_UNSUPPORTED`, naming the LTS or version to step through first).
- Backup is `pg_dump -Fc` of the product database to `/var/lib/<product>/backups/pre-<version>.dump` plus a copy of `/etc/<product>/`; it is verified with `pg_restore --list` before the sequence continues (`devops/backups-restore.md`). No backup, no upgrade.
- Migrations run from the new release directory as the migrator role: core first, then each enabled module in `DependsOn` order, one transaction per migration folder; the `current` symlink changes only after all succeed (`devops/migrations-in-deploy.md`).
- The switch is `ln -sfn releases/<new> current.tmp && mv -T current.tmp current` (atomic); the previous release directory is never deleted by the upgrade.
- Health check: `GET /api/v1/system/health` returns the new version and `Ok` for the database and every enabled module within 120 s, three consecutive passes 5 s apart; otherwise rollback.
- Automatic rollback: stop the new release, switch `current` back, `pg_restore --clean --if-exists` from the pre-upgrade dump, start, verify health, leave maintenance on until it passes; print exactly which step failed and where the log is. If the rollback itself fails, exit with the manual runbook steps and keep the dump and logs untouched.
- A lock with `flock /var/lib/<product>/upgrade.lock` allows one upgrade at a time; a stale lock after a crash is cleared only by `<product>ctl upgrade --resume` or `--abort`, which read the last logged step.

### Standard — adds

- Migrations are expand/contract inside a minor: the new release only adds (nullable columns, new tables, new indexes, dual write); destructive steps (drop, `NOT NULL` backfilled, rename) ship in the next MAJOR, so the previous code still runs on the new schema and a code-only rollback needs no restore (`backend/data/migrations.md`).
- Rollback chooses by what ran: if only expand migrations ran, switch back the symlink and keep the data written since; if a MAJOR contract step ran, restore the dump and accept the loss of data written after the backup, which is why MAJORs run in a closed maintenance window.
- A data migration estimated over 5 minutes is not run inside the upgrade: it becomes a resumable background job (`MigrationJobs (Name, Cursor, Status, UpdatedAt)`, batches of 5,000 rows, restart from `Cursor`), and the release works with both shapes until the job reports `Done`; `<product>ctl doctor` lists jobs not finished.
- Maintenance page: Nginx serves a static `503` file with a `Retry-After: 300` header while `maintenance on`; health and `ctl` calls bypass it (`devops/nginx-tls.md`).
- The window is agreed in writing with the client at least 3 working days ahead for MINOR and 10 for MAJOR, off-peak (Egypt: Thursday night or Friday morning, Africa/Cairo), with a named client contact on call and a rollback decision time (default: roll back if not healthy 60 minutes after start).
- `<product>ctl upgrade --dry-run <bundle>` runs verify and preflight and prints the plan, estimated downtime from the last backup duration, and any pending jobs, without changing anything.
- After success, the previous release stays for 2 further versions or 30 days (whichever is longer); `<product>ctl prune` removes older ones.

### Advanced — adds

- Restore time is measured with a rehearsal on a copy of the client's database once a quarter (`devops/disaster-recovery-drill.md`); if restore exceeds the agreed window, use a filesystem or LVM snapshot taken after stop, and roll back by reverting to it.
- With a replica, the upgrade promotes after health passes; the old primary is the instant rollback (`devops/postgres-replication-failover.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client on 2.9 upgrades to 4.1 | Preflight stops with `UPGRADE_PATH_UNSUPPORTED`: install the 3.x LTS first; nothing changed |
| Disk full during the dump | Backup fails, the sequence stops before `stop`; the site is still running |
| Migration 7 of 12 fails | Transaction of that folder rolls back; auto-rollback restores the dump and the old symlink; log shows migration name and error |
| Power cut mid-upgrade | `upgrade --resume` reads the log; before `switch` it restarts the old release, after it runs health and decides |
| Health fails only for one module | Whole upgrade rolls back; a module is never left half-working (`onprem/module-lifecycle-data.md`) |
| Data at 100× (database 5 GB to 500 GB) | `pg_dump` hours and restore days: Advanced applies (snapshot or replica); long migrations are background jobs; preflight prints the estimate and refuses a window shorter than it |
| Twice / parallel: two admins start `upgrade` | `flock` lock; the second exits `UPGRADE_IN_PROGRESS` with the first one's PID and step |

## Example — Standard, bash (systemd host)

```bash
#!/usr/bin/env bash
set -Eeuo pipefail
Product=acme
Bundle=$1
Log=/var/log/$Product/upgrade-$(date -u +%Y%m%dT%H%M%S).log
exec > >(tee -a "$Log") 2>&1
exec 9>/var/lib/$Product/upgrade.lock
flock -n 9 || { echo UPGRADE_IN_PROGRESS; exit 75; }

Prev=$(readlink -f /opt/$Product/current)
Dump=/var/lib/$Product/backups/pre-$(date -u +%Y%m%dT%H%M%S).dump

Rollback() {
  echo "ROLLBACK from step ${Step:-unknown}"
  systemctl stop $Product.service || true
  ln -sfn "$Prev" /opt/$Product/current.tmp && mv -T /opt/$Product/current.tmp /opt/$Product/current
  [ "${DbTouched:-0}" = 1 ] && pg_restore --clean --if-exists -d "$DATABASE_URL" "$Dump"
  systemctl start $Product.service
  ${Product}ctl health --wait 120
  exit 1
}

Step=verify;    ${Product}ctl verify "$Bundle"
Step=preflight; ${Product}ctl preflight "$Bundle"
Step=backup;    pg_dump -Fc "$DATABASE_URL" -f "$Dump" && pg_restore --list "$Dump" >/dev/null
trap Rollback ERR
Step=maintenance; ${Product}ctl maintenance on
Step=stop;        systemctl stop $Product.service
Step=extract;     New=$(${Product}ctl extract "$Bundle")
DbTouched=1
Step=migrate;     "$New/bin/${Product}ctl" migrate --core --modules
Step=switch;      ln -sfn "$New" /opt/$Product/current.tmp && mv -T /opt/$Product/current.tmp /opt/$Product/current
Step=start;       systemctl start $Product.service
Step=health;      ${Product}ctl health --wait 120 --passes 3
trap - ERR
${Product}ctl maintenance off
echo UPGRADE_OK
```

The real `<product>ctl` is the same sequence in TypeScript with the steps as named functions, so `--resume` can read the last logged step. Before `DbTouched=1` a failure only restarts the old release; the dump is restored only once migrations began.

## Verify

- [ ] `[M]` Kill the migration mid-run on a test copy: the old release serves again, the data equals the pre-upgrade dump, and the log names the failed step.
- [ ] `[M]` Upgrade with a full disk: preflight refuses; the running site is untouched.
- [ ] `[M]` `pg_restore --list` on the dump runs before `maintenance on`.
- [ ] `[S]` An upgrade from below `minCoreUpgradeFrom` exits `UPGRADE_PATH_UNSUPPORTED` and changes nothing.
- [ ] `[S]` A code-only rollback (symlink switch) on an expand-only release boots against the new schema.
- [ ] `[S]` `--dry-run` prints the plan and downtime estimate and writes nothing.
- [ ] `[A]` The quarterly rehearsal records restore time under the agreed window.

## Pitfalls

- **Migrating before the backup** → a failed migration has nothing to restore → backup, verify the dump, then migrate.
- **Switching the symlink before migrations finish** → new code on an old schema, or the reverse → switch only after migrations pass.
- **Rollback that restores the DB but forgets `/etc/<product>/`** → old code reads new config keys → copy config with the dump.
- **Long backfill inside the upgrade** → hours of downtime, a timeout kills it halfway → resumable background job.
- **Destructive migration in a MINOR** → code rollback impossible without data loss → contract steps only in a MAJOR window.
- **Deleting the previous release after success** → the next incident has nothing to switch to → keep two versions or 30 days.

## Related

`onprem/update-delivery-signing.md` · `onprem/versioning-release-channels.md` · `onprem/release-bundle-installer.md` · `onprem/module-lifecycle-data.md` · `onprem/onsite-backup-monitoring.md` · `onprem/diagnostics-support-bundle.md` · `devops/migrations-in-deploy.md` · `devops/backups-restore.md` · `devops/disaster-recovery-drill.md` · `practices/release-rollback.md` · `backend/data/migrations.md` · `backend/data/large-table-migrations.md`
