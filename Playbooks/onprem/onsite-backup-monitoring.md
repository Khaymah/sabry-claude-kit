# On-site backup and monitoring

- **Situation:** "who backs up the client's server", "what if their disk dies", restore test in the contract, "how does our Zabbix see your app", disk, certificate or license expiry alerts, "does it send data to you?".
- **Skip when:** we host the system (`devops/backups-restore.md`, `devops/monitoring-logs.md`); the client's platform team owns backup of the whole VM and the database is not ours to dump.
- **Decision:** the product ships its own backup and restore (`<product>ctl backup` and `restore`), scheduled by a systemd timer, encrypted with a client-held key, copied to a target the client provides, and proven by a quarterly restore test written into the contract. Monitoring is pull-based: `/healthz` and `/metrics` in Prometheus format for the client's Zabbix or Prometheus, plus email or syslog alerts from the product itself. Telemetry to the vendor is opt-in, aggregate only, and absent when air-gapped.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any on-prem client: daily encrypted backup, off-disk copy, `restore` documented, `/healthz` |
| Standard | Paying client: retention, systemd timer, copy to NFS/S3/other server, `/metrics`, disk/cert/license alerts, quarterly restore test in the contract |
| Advanced | SLA or large data: WAL archiving and point-in-time restore (`devops/postgres-pitr.md`), measured RTO, immutable target, alert routing to the client's NOC |

## Rules

### Minimum — always, never cut

- `<product>ctl backup` produces one archive: `pg_dump -Fc --no-owner` of core and every `mod_*` schema, the data dir files (`/var/lib/<product>/files`), and `/etc/<product>` config. The license file and `manifest.json` version are included so a restore knows which release it needs.
- Encrypt with `age` to the client's public key (`/etc/<product>/backup.pub`). The server can write backups but cannot read them; the private key is the client's (`security/backup-security.md`, `security/encryption-at-rest-key-rotation.md`).
- A backup on the same disk is not a backup: the job copies to a client-provided target and fails if none is configured or reachable. The first-run wizard (`onprem/config-first-run.md`) asks for it.
- The job fails loudly: non-zero exit logs `Level: error`, emails the admin address and raises a failing check in `doctor`; no backup in 26 hours shows `fail` on `/admin/system`.
- Verify before upload: `pg_restore --list` succeeds and size is at least 50% of yesterday's; checksum the archive, store `.sha256` next to it. Prune only after upload and checksum succeed.
- `<product>ctl restore <archive> --key backup.key` is the only documented restore path; it refuses to run over a database that is not empty unless `--replace` is given, and takes a safety backup first.
- Expiry never blocks backup, restore or export (license rule): both commands work with an expired license.

### Standard — adds

- A systemd timer, not cron: `<product>-backup.timer` with `OnCalendar=*-*-* 02:00`, `RandomizedDelaySec=20min`, `Persistent=true` so a missed run happens after boot (`devops/cron-systemd-timers.md`).
- Retention defaults 14 daily, 8 weekly, 12 monthly, configurable in `SystemSettings.BackupRetention`; pruning runs on the target through the same command.
- Targets, configured in settings and validated at save: a mounted NFS/SMB path, an S3-compatible bucket (MinIO, Ceph, cloud), or another server over SFTP. The target credential is write plus list only when the target supports it.
- Contract clause: a restore test every quarter on a scratch server, performed by the client with our help, ending in a signed one-page record (date, archive, restore time, row counts of key tables). No record, no RPO/RTO promise (`onprem/pricing-contracts-sla.md`).
- `/healthz` (liveness, anonymous, `ok`) and `/readyz` (DB reachable) for load balancers; `/metrics` Prometheus text, protected by a bearer token in `SystemSettings` or bound to an internal interface, never public (`quality/observability/metrics.md`).
- Metrics are bounded-label: `product_http_requests_total{route,status_class}`, `product_http_request_duration_seconds`, `product_job_queue_depth`, `product_last_backup_timestamp_seconds`, `product_backup_last_success`, `product_license_expiry_seconds`, `product_cert_expiry_seconds`, `product_disk_free_bytes{path}`, `product_module_enabled{module}`.
- Built-in alerts to the admin's email and syslog (`facility local0`): disk free < 20% (warn) and < 10% (crit), TLS cert < 30 days, license < 60 days and grace entered, backup older than 26 hours, failed migrations, queue stuck. Each repeats at most once a day, with a recovery message once.
- Ship a Zabbix template and a Prometheus rules file in the release bundle (`alerts/`); the client imports, we do not host.

### Advanced — adds

- WAL archiving to the client's target and point-in-time restore; the drill measures RTO against the contract.
- Object-lock or snapshot-protected target; a second copy off-site.
- Syslog output as CEF or RFC 5424 for the client's SIEM.

## Telemetry

- Off by default and off always when `Deployment=airgapped` (`onprem/air-gapped-offline.md`). Enabling needs a client admin and shows exactly what is sent.
- Aggregate only: version, edition, enabled module names, seat count, counts bucketed, error-rate class. No hostnames, IPs, user ids, emails, content, license-private data (`onprem/fleet-version-tracking.md`).
- Sent over HTTPS to one documented host; failure is silent and never queues indefinitely.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Target unreachable at 02:00 | Backup kept locally (up to 2 archives), job exits `1`, alert emailed; the next run retries the pending upload first |
| Restore into a newer or older release | `restore` reads the manifest version; refuses an incompatible release with the required `<product>ctl upgrade` path |
| Backup key lost by the client | Backups are unrecoverable; the wizard and handover doc say so, and we keep no copy |
| Data at 100x: 800 GB database | `pg_dump -Fc -j 4` to a temp dir with space check first; above 200 GB the wizard recommends WAL archiving and refuses to promise a nightly dump window |
| Twice / parallel: timer fires while a manual backup runs | A `flock` on `/run/<product>/backup.lock`; the second exits `75` and logs "backup in progress", no overlap |
| `/metrics` scraped every 5 s by two tools | Metrics served from in-memory counters; no query per scrape; slow gauges (disk, license) cached 30 s |
| Client's Zabbix cannot parse Prometheus | Use Zabbix's Prometheus preprocessing, or the shipped template using HTTP agent items on `/metrics` |

## Example — Standard, systemd

```ini
[Unit]
Description=product backup

[Service]
Type=oneshot
User=product
ExecStart=/usr/local/bin/productctl backup --encrypt-to /etc/product/backup.pub --copy-to-configured-target
Nice=10
IOSchedulingClass=idle

[Install]
WantedBy=multi-user.target
```

```ini
[Unit]
Description=product nightly backup

[Timer]
OnCalendar=*-*-* 02:00
RandomizedDelaySec=20min
Persistent=true

[Install]
WantedBy=timers.target
```

```yaml
groups:
  - name: product
    rules:
      - alert: ProductBackupStale
        expr: time() - product_last_backup_timestamp_seconds > 93600
        for: 5m
      - alert: ProductLicenseExpiring
        expr: product_license_expiry_seconds < 60 * 86400
```

Other stacks: backup and metrics contracts are the same for any runtime.

## Verify

- [ ] `[M]` `productctl backup` then `productctl restore` into an empty scratch database on another machine gives matching row counts.
- [ ] `[M]` With the target unplugged the command exits non-zero and `/admin/system` shows backup `fail`.
- [ ] `[M]` The archive cannot be opened on the server without the client's private key.
- [ ] `[S]` `systemctl list-timers` shows the timer; a second concurrent run exits `75`.
- [ ] `[S]` `curl -H "Authorization: Bearer ..." /metrics` returns the listed series; without the token, `401`.
- [ ] `[S]` The quarterly restore record exists for the last quarter.
- [ ] `[A]` Restore to a chosen timestamp matches expected data and its duration is within RTO.

## Pitfalls

- **Backup target mounted on the same disk or volume** → one failure takes both → refuse a target on the same filesystem as the data dir.
- **Cron job with no failure signal** → silent for months, found at the first disaster → timer plus a staleness check.
- **Dump of core only** → module schemas and uploaded files missing at restore → one archive covering every `mod_*` schema and the files dir.
- **`/metrics` public** → versions and sizes exposed → token or internal interface.
- **Metric label with tenant or user id** → series explosion on the client's Prometheus → route pattern and status class only.
- **Telemetry on by default** → a failed security review and a broken air-gapped promise → opt-in, visible payload.

## Related

`onprem/diagnostics-support-bundle.md` · `onprem/config-first-run.md` · `onprem/upgrade-migrations-rollback.md` · `onprem/air-gapped-offline.md` · `onprem/license-enforcement.md` · `devops/backups-restore.md` · `devops/monitoring-logs.md` · `devops/disaster-recovery-drill.md` · `security/backup-security.md`
