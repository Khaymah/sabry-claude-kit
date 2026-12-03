# OS patching and reboots

- **Situation:** "is the server up to date", "reboot required" for weeks, a critical OpenSSH or OpenSSL CVE in the news, Postgres restarted by itself in the middle of the day, `/boot` full of old kernels, an Ubuntu version at end of life, patching 20 client servers.
- **Skip when:** a managed platform patches the OS; app dependencies and Bun versions (`practices/dependency-management.md`); a Postgres major upgrade (`devops/postgres-major-upgrade.md`).
- **Decision:** security updates install automatically every day without automatic reboot, except Postgres and PgBouncer packages, which wait for the monthly patch window; in that window the owner takes a snapshot, runs a full upgrade, then either reboots (kernel or `reboot-required`) or redeploys the current release so the app picks up new libraries without downtime; a server whose Ubuntu release leaves standard support is replaced by a new one, never upgraded in place. Window day and cadence are defaults when the project has none; daily security updates and a reboot within 14 days of a kernel fix are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any server: unattended security updates, no auto-reboot, reboot-required alert, LTS release in support |
| Standard | Production: monthly window with snapshot, Postgres and PgBouncer held for the window, needrestart rules, same-day path for exploited CVEs |
| Advanced | Many servers or SLA: patch inventory report, rolling reboots behind a load balancer, Livepatch where licensed |

## Rules

### Minimum — always, never cut

- `unattended-upgrades` on with the security pocket only and `Automatic-Reboot "false"` (`devops/vps-setup.md`); `Remove-Unused-Kernel-Packages "true"` so `/boot` does not fill.
- `/var/run/reboot-required` older than 7 days alerts (`devops/monitoring-logs.md`); a kernel fix is rebooted within 14 days, sooner when it is exploited in the wild.
- Only an Ubuntu LTS inside standard support runs production (5 years per LTS: 24.04 into 2029, 22.04 into 2027; 20.04 ended in 2025). Plan the replacement a year before the end.
- A release upgrade (`do-release-upgrade`) never runs on production: a new server on the new LTS is built from the repo and backups and traffic is moved (`devops/disaster-recovery-drill.md`).
- Never run `apt upgrade` on production while a deploy or backup is running; check the deploy lock and the backup timer first.

### Standard — adds

- `Package-Blacklist` (regular expressions matched from the start of the name) holds `postgresql-` and `pgbouncer` for unattended runs: their package upgrade restarts the server process, which belongs in the window, not at a random hour. Postgres minor updates therefore arrive in the window (or the same-day path), not through the nightly unattended run.
- needrestart in automatic mode, but `override_rc` excludes `postgresql`, `pgbouncer` and the `app` units from automatic restarts; they restart in the window through a redeploy of the current release, which is the zero-downtime path (`devops/deploy-zero-downtime.md`).
- With the PGDG repository, install only `postgresql-<major>` packages, never the unversioned `postgresql` metapackage, so a full upgrade cannot pull a new major and create a second cluster.
- Monthly window at the lowest-traffic hour seen in the access logs (written in UTC, chosen in Africa/Cairo time; Cairo has DST): snapshot, confirm last night's backup heartbeat, `full-upgrade`, reboot or redeploy, check `/ready` (it proves the database; `/health` does not) and the error rate for 15 minutes.
- Same-day path: a CVE with a public exploit in a package exposed to the internet (OpenSSH, OpenSSL, Nginx) is patched by hand within 24 hours, without waiting for the window.

### Advanced — adds

- A weekly inventory across servers: pending security updates, reboot-required age, uptime, release end-of-support date; one message for all servers, not one per server.
- Several app servers reboot one at a time, each drained from the load balancer first (`devops/nginx-load-balancing.md`).
- Canonical Livepatch reduces kernel reboots; confirm the Ubuntu Pro licence covers a client's commercial servers before enabling.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Ubuntu security update for `postgresql-16` arrives on a Tuesday at noon Cairo | Blacklisted for unattended runs; it installs in the next window (or the same-day path if it is an exploited CVE), with a snapshot first |
| OpenSSL update installed overnight | needrestart restarts Nginx and other services automatically; the app units are excluded, the alert lists them, and the next window's redeploy restarts them without downtime |
| `reboot-required` present for 9 days | The alert started at day 7 as a warning, not a page, and repeats until the reboot; the reboot happens in the next window or a dedicated one |
| Kernel fix for an actively exploited local privilege escalation | Same-day reboot in the lowest-traffic hour, after a snapshot; on one VPS that is about 1–2 minutes of downtime, announced to the client |
| Provisioning script fails with "Could not get lock /var/lib/dpkg/lock-frontend" | Unattended upgrades are running; apt waits with `-o DPkg::Lock::Timeout=600` and then proceeds; never delete the lock file |
| PGDG `postgresql` metapackage installed, `full-upgrade` pulls a new major | A second cluster appears on port `5433`; remove it with `pg_dropcluster`, purge the new major, hold to versioned packages only |
| Attacker targets an OpenSSH pre-auth bug announced today | Security pocket patch applied within 24 hours by the daily run, or by hand the same day; `sshd` restarted by needrestart; key-only auth and fail2ban do not replace the patch |
| Data at 100×: 30 client servers | The weekly inventory script reads `/usr/lib/update-notifier/apt-check` and `reboot-required` over SSH as `admin` and sends one table; servers are patched in batches, not all in one night |
| Twice / parallel: two app servers rebooted in the same minute | Never: rolling order, the second starts only after the first is back in the upstream and healthy |
| `/boot` at 100% blocks a kernel install | `apt autoremove --purge` removes old kernels; `Remove-Unused-Kernel-Packages` prevents a repeat |

## Example — Standard, config and window script

```text
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
Unattended-Upgrade::Automatic-Reboot "false";
Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";
Unattended-Upgrade::Remove-Unused-Dependencies "true";
Unattended-Upgrade::Package-Blacklist { "postgresql-"; "pgbouncer"; };
```

```perl
$nrconf{restart} = 'a';
$nrconf{override_rc}->{qr(^postgresql)} = 0;
$nrconf{override_rc}->{qr(^pgbouncer)} = 0;
$nrconf{override_rc}->{qr(^app[@-])} = 0;
```

```bash
set -euo pipefail
exec 9>/var/lock/app-deploy.lock
flock -n 9 || { echo "deploy running, try later"; exit 1; }
systemctl is-active --quiet app-backup.service && { echo "backup running"; exit 1; }
export DEBIAN_FRONTEND=noninteractive
apt-get -o DPkg::Lock::Timeout=600 update
apt-get -y -o DPkg::Lock::Timeout=600 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold full-upgrade
apt-get -y -o DPkg::Lock::Timeout=600 autoremove --purge
flock -u 9
if [ -f /var/run/reboot-required ]; then
  echo "reboot required by: $(cat /var/run/reboot-required.pkgs 2>/dev/null | tr '\n' ' ')"
  systemctl reboot
else
  Live=$(cat /srv/app/live-port)
  Release=$(basename "$(readlink -e "/srv/app/slots/$Live")")
  sudo -u deploy /usr/local/bin/deploy "$Release"
fi
```

`qr(^app[@-])` matches `app@3000` and `app-worker` but not `apparmor` or `apport`. The first block is `/etc/apt/apt.conf.d/52unattended-local` (the periodic lines may already be in `20auto-upgrades`); the second is `/etc/needrestart/conf.d/50-app.conf`. The window script runs as root by `admin` after the provider snapshot; it takes the same `flock` as the deploy script so the two never overlap, and `app-backup.service` stands for the project's backup unit (`devops/backups-restore.md`). Redeploying the live release uses the blue/green switch, so library updates reach the app with no dropped request. After a reboot, enabled units come back by themselves (`devops/process-manager-systemd.md`); check `/health` from outside. Other stacks: Debian is the same; RHEL family uses `dnf-automatic` with `upgrade_type = security`.

## Verify

- [ ] `[M]` `unattended-upgrade --dry-run --debug` lists the security origin and no automatic reboot.
- [ ] `[M]` `lsb_release -d` shows an LTS still in standard support.
- [ ] `[S]` `apt-config dump | grep Package-Blacklist` shows `postgresql-` and `pgbouncer`.
- [ ] `[S]` During a window run, an outside `curl` loop on `/health` prints no failure when no reboot is needed.
- [ ] `[A]` The weekly inventory message lists every server with pending updates and reboot age.

## Pitfalls

- **`Automatic-Reboot "true"`** → reboots at a random hour, sometimes mid-backup → planned window.
- **Postgres in the unattended run** → database restarts at noon → held for the window.
- **In-place release upgrade on production** → half-upgraded server, no way back → new server, move traffic.
- **Patching all client servers in one night** → one bad update breaks all of them at once → batches.

## Related

`devops/vps-setup.md` · `devops/monitoring-logs.md` · `devops/deploy-zero-downtime.md` · `devops/postgres-major-upgrade.md` · `devops/nginx-load-balancing.md` · `devops/disaster-recovery-drill.md`
