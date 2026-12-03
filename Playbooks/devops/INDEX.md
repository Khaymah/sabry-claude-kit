# DevOps playbooks

Pick 1–3 files whose situation matches the task. File paths in this table are relative to this folder; paths inside playbooks are relative to `Playbooks/`. `planned` = not written yet: work without it and say so.

Owner default hosting: one VPS with Nginx, Bun under systemd, PostgreSQL on the same VPS or managed. No Docker unless the client asks.

| Situation | File | Status |
|---|---|---|
| New VPS, harden the server, SSH keys, firewall, deploy user | `vps-setup.md` | ✅ |
| Nginx in front of Bun, HTTPS certificate, uploads blocked, wrong client IP, websockets | `nginx-tls.md` | ✅ |
| Deploy without downtime, rollback, migration during a deploy | `deploy-zero-downtime.md` | ✅ |
| GitHub Actions, auto deploy, secrets, approval before production | `ci-cd.md` | ✅ |
| Backups, restore test, point-in-time recovery, uploaded files backup | `backups-restore.md` | ✅ |
| Server logs, disk full, uptime alerts, what to be alerted on | `monitoring-logs.md` | ✅ |
| Too many connections, slow queries, vacuum, Postgres config on a small VPS, major upgrade | `postgres-ops.md` | ✅ |
| App stops after SSH closes or reboot, crash loop, worker process, PM2 or systemd | `process-manager-systemd.md` | ✅ |
| Nightly or periodic server scripts, crontab, a script that silently stopped | `cron-systemd-timers.md` | ✅ |
| Adding Redis, Redis eating RAM, eviction, exposed 6379 | `redis-ops.md` | ✅ |
| Upgrade Postgres to a new major version, end-of-life version | `postgres-major-upgrade.md` | ✅ |
| Staging server for client testing, test keys, copying production data | `staging-environment.md` | ✅ |
| VPS or provider account lost, rebuild from scratch, RTO/RPO, recovery drill | `disaster-recovery-drill.md` | ✅ |
| "No space left on device", disk at 100%, pg_wal huge | `disk-full-runbook.md` | ✅ |
| DDoS or bot flood, put Cloudflare in front, hide origin IP, WAF | `cloudflare-ddos-waf.md` | ✅ |
| Emergency access when the owner is unreachable or a key or 2FA device is lost; client handover of access | `break-glass-access.md` | ✅ |
| Running Bun in production: pinned version, upgrades, Bun.serve limits and timeouts, CPU or architecture crashes | `bun-production.md` | ✅ |
| Certificate expired or renewal failing, wildcard certificate, Let's Encrypt rate limit, renewal broke behind Cloudflare | `cert-renewal.md` | ✅ |
| Where to keep deploy keys and secrets in GitHub Actions, fork PRs and secrets, secret leaked in CI log, rotate the deploy key | `ci-secrets.md` | ✅ |
| The client insists on their AWS account: root, users, EC2, security groups, RDS or Postgres on EC2, S3, budgets | `client-cloud-aws-basics.md` | ✅ |
| Know when a scheduled job or the queue worker silently stopped: heartbeat checks, start/exit-code pings, false "job missing" alerts | `cron-heartbeat-monitoring.md` | ✅ |
| Move the site to a new server via DNS, domain expired, who owns the client's domain, dangling subdomain, DNSSEC broke after changing DNS provider | `dns-management.md` | ✅ |
| The client requires Docker: image, compose, ports that bypass ufw, logs filling disk, data in containers | `docker-when-client-asks.md` | ✅ |
| Emails go to spam, set up SPF DKIM DMARC for a new email provider, SPF permerror, Gmail bulk sender rules | `email-deliverability-dns.md` | ✅ |
| Add or change an environment variable on the server safely, env file syntax, drift between environments | `env-config-management.md` | ✅ |
| Bots hammering SSH or Nginx, ban IPs that hit the rate limit, alert on SSH login, fail2ban useless behind Cloudflare, banned myself | `fail2ban-intrusion.md` | ✅ |
| CI is slow, cache bun install, docs-only PR stuck waiting for a required check, path filters, merge queue | `github-actions-pipelines.md` | ✅ |
| Launch day: move the client from Excel or an old system, import legacy data and balances, go/no-go, first two weeks | `go-live-cutover.md` | ✅ |
| The hosting bill is too high, forgotten boxes or snapshots, egress spike, who pays hosting, re-billing USD costs in EGP | `hosting-cost-control.md` | ✅ |
| Keep uploaded files on the VPS disk instead of S3, serve private files through Nginx, move to object storage later | `local-disk-file-storage.md` | ✅ |
| Search logs across servers, keep logs after the server dies, send logs to Loki or Better Stack, token visible in shipped logs | `log-shipping.md` | ✅ |
| Where migrations run during the deploy, two servers migrated at once, CREATE INDEX CONCURRENTLY fails in a migration, merged migration never ran | `migrations-in-deploy.md` | ✅ |
| New production server end to end: what order, what is still missing before launch, acceptance check, inherited server | `new-server-checklist.md` | ✅ |
| Host a Next.js app on our VPS instead of Vercel: standalone build, blue/green, chunks and server actions after deploy, ISR, image optimizer | `nextjs-self-hosting.md` | ✅ |
| Nginx in front of several app servers, a server down sends errors to half the users, POST executed twice, drain a server before reboot | `nginx-load-balancing.md` | ✅ |
| Set up an S3/R2 bucket for uploads, which keys the app gets, CORS error on direct upload, storage bill growing, is the bucket public | `object-storage-s3.md` | ✅ |
| Server updates, reboot required for weeks, critical OpenSSH/OpenSSL CVE, Postgres restarted by itself, Ubuntu end of life | `os-patching.md` | ✅ |
| Install and configure PgBouncer, too many clients with several instances, prepared statement does not exist, LISTEN stopped after PgBouncer | `pgbouncer-setup.md` | ✅ |
| Restore the database to a moment ("yesterday 3 pm"), wrong DELETE, set up pgBackRest and WAL archiving, how far back can we go | `postgres-pitr.md` | ✅ |
| Standby database, streaming replica, promote the replica when the primary dies, replication lag, slot filling pg_wal | `postgres-replication-failover.md` | ✅ |
| A preview link per pull request for the client, previews eating the staging server, preview database per branch | `preview-environments.md` | ✅ |
| Move a live app to another hosting provider or a new server with minimal downtime | `provider-migration.md` | ✅ |
| One server is not enough, add a second app server, move the database to its own server, cron ran twice after adding a server | `scaling-out-multi-server.md` | ✅ |
| Host a landing page, Astro site or SPA build on Nginx: deep-link refresh, old chunks after deploy, headers, old URLs | `static-site-hosting.md` | ✅ |
